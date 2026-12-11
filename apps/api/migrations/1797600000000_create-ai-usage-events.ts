import type { ColumnDefinitions, MigrationBuilder } from "node-pg-migrate";

export const shorthands: ColumnDefinitions | undefined = undefined;

/**
 * ai_usage_events: ONE ROW PER ANTHROPIC API CALL (ticket 838fca8, epic
 * cc203ca).
 *
 * WHY THIS TABLE EXISTS. Nicole asked, live: "how much money I spent on my
 * most recent search that I did? It looks like I got 68 jobs." Nothing
 * recorded it, so the answer had to be RECONSTRUCTED -- count rows in
 * application_resume_scores, infer one cache write plus 67 cache reads from
 * the shape of the prompt, multiply by a hand-entered price table. That
 * produced ~$0.33 (range $0.29-0.36), probably right, but a reconstruction
 * rather than a measurement. Every Anthropic response already carries a
 * `usage` object; it is free to record at the call site and impossible to
 * recover afterwards.
 *
 * PER-CALL ROWS, NOT A DAILY ROLLUP. Her question was about ONE search run,
 * and per-call rows can always be aggregated into a rollup later while a
 * rollup can never be un-aggregated back into "what did THAT run cost".
 * Volume is tiny by any database standard: her 68-job, 1-resume run is 68
 * rows.
 *
 * THE FOUR TOKEN COLUMNS ARE THE WHOLE POINT, AND THEY STAY SEPARATE.
 * `input_tokens`, `output_tokens`, `cache_creation_input_tokens` and
 * `cache_read_input_tokens` are priced at four DIFFERENT rates -- for
 * claude-sonnet-5-5 the spread between a cache write and a cache read is
 * 25x ($2.50 vs $0.10 per MTok). The reconstruction above turned entirely
 * on "one cache write plus 67 cache reads"; collapsed into a single
 * token count, those rows could not be turned into money at all. The
 * column names are deliberately the API's OWN field names, so anyone
 * comparing a row against a logged `usage` object does not have to
 * translate.
 *
 * NO DOLLAR COLUMN, DELIBERATELY. Model prices change, models retire, and
 * a stored dollar figure silently becomes a lie that no later price
 * correction can reach. Cost is DERIVED on read from these token counts
 * and a human-maintained price table that lives in source, not in the
 * database: apps/api/src/integrations/anthropic/pricing.ts (read by
 * scripts/ai-spend.ts). Changing a price there changes every historical
 * figure the report prints, which is the property the epic asked for.
 *
 * `feature` HAS NO VALUE CHECK, ON PURPOSE. The closed set of labels lives
 * in TypeScript (AI_FEATURES in src/integrations/anthropic/usage.ts), where
 * a typo is a compile error and an unlabelled call is unconstructable. A
 * CHECK here would add a second, redundant list that an applied migration
 * can never update -- so the first call from a NEW feature (ApplyBot's
 * field mapping is next) would raise 23514, the recorder would swallow it
 * (recording must never break a feature), and that feature's spend would
 * be silently missing: exactly the "we spent nothing on X" vs "nobody
 * recorded X" ambiguity this table exists to remove. A non-empty check is
 * kept, because an empty label really is a bug.
 *
 * `outcome` AND `error_name` EXIST SO RETRIES ARE VISIBLE. A call that
 * throws (API error, timeout, refusal-shaped failure) records an
 * `outcome = 'error'` row with zero tokens. Zero is the honest number: a
 * non-streaming request that fails returns an error body, never a `usage`
 * object, and a request rejected before inference bills nothing -- but a
 * failed call that records NOTHING makes a retry storm invisible, which is
 * how a cost table starts disagreeing with the invoice. An 'ok' row may
 * never carry an error_name; an 'error' row may (it is derived from the
 * error's class name, never its message, which can echo request content --
 * same discipline as src/resumes/analysis.ts's describeError).
 *
 * NO user_id COLUMN. The recording seam is the single client-construction
 * site in src/server.ts (de908d2's fable review identified it as the one
 * place that needs zero changes to any calling feature), and that seam has
 * no user in scope -- resume analysis and scoring both reach it through
 * code that was deliberately not widened by this ticket. Spend is
 * therefore attributable per FEATURE and per TIME WINDOW, not per user.
 * That is enough for the question asked, and it is the first thing a
 * follow-up ticket should add once friends are really using this (CLAUDE.md
 * expects multi-user within weeks): it costs plumbing a context argument
 * through buildScoringTargets, not a reshape of this table.
 *
 * INDEXES. Both report queries are time-bounded: "what did this search run
 * cost" (a window around search_runs.started_at..completed_at) and "what
 * did feature X cost this month". (occurred_at) serves the first,
 * (feature, occurred_at) the second. bigserial id, so rows from the same
 * millisecond still have a stable, insertion-ordered tiebreak.
 */

const TABLE = "ai_usage_events";
const ERROR_NAME_CHECK = `${TABLE}_error_name_requires_error`;

export async function up(pgm: MigrationBuilder): Promise<void> {
  pgm.createTable(TABLE, {
    id: { type: "bigserial", primaryKey: true },
    // Captured by the recorder when the call RETURNED (or threw), not
    // defaulted to the INSERT's own now(): the write is fire-and-forget,
    // so the two can differ, and the call's own clock is the one a
    // search-run window has to line up against.
    occurred_at: { type: "timestamptz", notNull: true, default: pgm.func("now()") },
    feature: { type: "text", notNull: true, check: "length(btrim(feature)) > 0" },
    // What ACTUALLY served the call -- the recorder prefers the response's
    // own `model` over the requested one, because `fallbacks: "default"`
    // (both existing call sites send it) can answer on a different model,
    // at that model's prices.
    model: { type: "text", notNull: true, check: "length(btrim(model)) > 0" },
    outcome: { type: "text", notNull: true, check: "outcome IN ('ok', 'error')" },
    error_name: { type: "text" },
    input_tokens: { type: "integer", notNull: true, default: 0, check: "input_tokens >= 0" },
    output_tokens: { type: "integer", notNull: true, default: 0, check: "output_tokens >= 0" },
    cache_creation_input_tokens: {
      type: "integer",
      notNull: true,
      default: 0,
      check: "cache_creation_input_tokens >= 0",
    },
    cache_read_input_tokens: {
      type: "integer",
      notNull: true,
      default: 0,
      check: "cache_read_input_tokens >= 0",
    },
  });

  // One direction only, not a biconditional: a successful call must not
  // carry an error name, while a failed one is allowed to have none (an
  // error whose class name cannot be read is still worth a row). Writing it
  // as `(outcome = 'ok') = (error_name IS NULL)` would make a nameless
  // failure unrecordable, and the recorder swallows its own failures -- so
  // that row would just vanish.
  //
  // Named explicitly rather than passed as createTable's table-level
  // `constraints.check`, which Postgres would auto-name
  // "ai_usage_events_chck" -- a name that tells whoever hits the violation
  // nothing about which rule they broke.
  pgm.addConstraint(TABLE, ERROR_NAME_CHECK, {
    check: "outcome <> 'ok' OR error_name IS NULL",
  });

  pgm.createIndex(TABLE, [{ name: "occurred_at", sort: "DESC" }]);
  pgm.createIndex(TABLE, ["feature", { name: "occurred_at", sort: "DESC" }]);
}

export async function down(pgm: MigrationBuilder): Promise<void> {
  // Drops the table and both its indexes. Recorded usage is NOT
  // recoverable afterwards, and is not backfillable from anywhere else --
  // the token counts only ever existed in the API responses that produced
  // them. That is accepted: this table is observability, and rolling this
  // migration back is an operator deliberately removing it.
  pgm.dropTable(TABLE);
}
