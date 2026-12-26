import type { FastifyInstance, FastifyReply } from "fastify";
import { requireSession } from "../auth/session.js";
import { getPool } from "../db/client.js";
import {
  PRICE_TABLE_DATING_CAVEAT,
  PROMPT_VERSION_CAVEAT,
  readUsageGroupsReadOnly,
  summarizeSpend,
} from "../integrations/anthropic/usage-report.js";
import { isOperatorEmail } from "./operator.js";

/**
 * GET /admin/ai-spend -- OPERATOR-ONLY visibility into what this app has
 * spent on Anthropic (ticket 18aefc8, epic cc203ca).
 *
 * NOT ON THE CUSTOMER DASHBOARD, AND NOT LINKED FROM ANYWHERE. Nicole,
 * mid-ticket: "to be clear you arent adding it to the customer dashboard r
 * u?" -- she was right that the first draft of this ticket had drifted
 * there. This route answers an operator's question ("what does running
 * this app cost me"), not a job-seeker's, and nothing in apps/web ever
 * calls it, links to it, or knows it exists.
 *
 * THE GATE: requireSession (this app's one auth mechanism, unchanged) PLUS
 * isOperatorEmail -- see operator.ts's header for the full argument on why
 * OPERATOR_EMAIL rather than OPERATOR_USER_ID, why not a role/permission
 * system, and why the failure mode is 404 rather than 403. Both "no
 * operator configured" and "signed in, but not the operator" answer with
 * the exact same response, constructed in exactly one place below
 * (notFound, which uses reply.callNotFound() -- see its own doc comment
 * for why that specific call matters) -- the whole point is that neither
 * case admits the route's existence to the one case that matters, an
 * AUTHENTICATED friend who finds or guesses the URL. This route is GATED,
 * not HIDDEN: an unauthenticated prober still learns the route exists (it
 * gets 401 from requireSession, not the 404 a nonexistent path would
 * give) -- see notFound's doc comment for why that gap is left open on
 * purpose rather than papered over.
 *
 * THE AGGREGATION IS NOT RE-INVENTED HERE. readUsageGroupsReadOnly and
 * summarizeSpend are the exact functions scripts/ai-spend.ts's CLI report
 * calls (src/integrations/anthropic/usage-report.ts) -- same query, same
 * pricing arithmetic, same caveats. Two cost calculators that can disagree
 * is the divergence class this project keeps paying for (see that
 * module's header); this route and the CLI are provably the same
 * calculator rather than two that merely look alike today.
 *
 * NO user_id SCOPING: ai_usage_events has no user_id column at all (see
 * migration 1797600000000's header) -- it is attributable per feature and
 * time window, not per user, so there is nothing to scope by user here.
 * That is a property of the table, not an oversight this route repeats:
 * unlike ticket 1c6551f's script (which read genuinely per-user rows
 * without scoping them, a real bug once more than one person uses the
 * app), an operator cost report is supposed to answer for the whole app.
 */

interface AiSpendQuery {
  days?: string;
  since?: string;
  until?: string;
  feature?: string;
}

const DEFAULT_DAYS = 30;

/** Generous on purpose -- ai_usage_events has only existed since migration
 * 1797600000000, so any window this wide already covers every row the
 * table could possibly hold -- but it is a real, finite ceiling, not
 * merely `Number.isFinite`, which a value like `1e15` also satisfies
 * while still landing outside Date's representable range once multiplied
 * out below (see parseQuery's own comment). ~137 years. */
const MAX_DAYS = 50_000;

type QueryError = { ok: false; message: string };
type QueryOk = { ok: true; from: Date; to: Date; feature: string | null };

function parseQuery(query: AiSpendQuery): QueryOk | QueryError {
  const hasDays = query.days !== undefined && query.days !== "";
  const hasSince = query.since !== undefined && query.since !== "";
  const hasUntil = query.until !== undefined && query.until !== "";

  if (hasDays && hasSince) {
    return { ok: false, message: "Pick ONE of days or since/until, not both." };
  }
  if (hasUntil && !hasSince) {
    return { ok: false, message: "until only makes sense together with since." };
  }

  const to = hasUntil ? new Date(query.until as string) : new Date();
  if (Number.isNaN(to.getTime())) {
    return {
      ok: false,
      message: `until is not a date I can parse: ${JSON.stringify(query.until)}.`,
    };
  }

  if (hasSince) {
    const from = new Date(query.since as string);
    if (Number.isNaN(from.getTime())) {
      return {
        ok: false,
        message: `since is not a date I can parse: ${JSON.stringify(query.since)}.`,
      };
    }
    if (to <= from) {
      return { ok: false, message: "until must be after since." };
    }
    return { ok: true, from, to, feature: query.feature ?? null };
  }

  let days = DEFAULT_DAYS;
  if (hasDays) {
    const parsed = Number(query.days);
    // `Number.isFinite(1e15)` is true -- 1e15 is an ordinary finite number,
    // just a vastly implausible window (over 2.7 trillion years). Bounded
    // explicitly below rather than trusting isFinite alone (opus review,
    // ticket 18aefc8, reproduced live): an unbounded `days` can still send
    // `to.getTime() - days * 86_400_000` outside Date's representable
    // range, producing an Invalid Date that this function would otherwise
    // wave through to the database -- see MAX_DAYS and the from.getTime()
    // check below for where that is actually caught.
    if (!Number.isFinite(parsed) || parsed <= 0 || parsed > MAX_DAYS) {
      return {
        ok: false,
        message: `days must be a positive number no greater than ${MAX_DAYS}, got ${JSON.stringify(query.days)}.`,
      };
    }
    days = parsed;
  }
  const from = new Date(to.getTime() - days * 24 * 60 * 60 * 1000);
  // Defence in depth, not redundant with the MAX_DAYS check above: that
  // check only bounds the `days` QUERY PARAM, so this is also what catches
  // any future window-construction path that does not go through it.
  // Needed because a 500 here is not merely an ugly response to the
  // operator -- src/integrations/anthropic/usage-report.ts's
  // readUsageGroupsReadOnly runs inside a transaction on the SHARED pool,
  // and reaching Postgres with an Invalid Date aborts that transaction (see
  // that function's own header for what an unhandled error in it used to
  // do to the NEXT, unrelated request).
  if (Number.isNaN(from.getTime())) {
    return {
      ok: false,
      message: `days produces a window start outside the representable date range: ${JSON.stringify(query.days)}.`,
    };
  }
  return { ok: true, from, to, feature: query.feature ?? null };
}

/**
 * The SAME 404 whether OPERATOR_EMAIL is unset or set to someone else's
 * email -- confirmed byte-identical between those two cases (opus review,
 * ticket 18aefc8): same status, same empty body, no database touched by
 * either path, so there is no timing or shape tell between "unconfigured"
 * and "configured to somebody else."
 *
 * `reply.callNotFound()`, NOT `reply.code(404).send()` -- the fix for what
 * that review also found: a hand-built 404 is NOT Fastify's own "no such
 * route" 404 (which is JSON, `{"message":"Route GET:... not found",...}`),
 * so an authenticated, non-operator caller could tell this route EXISTS
 * from a genuinely nonexistent path by its empty body. This route is
 * GATED, not HIDDEN -- see this file's own header and operator.ts's: the
 * route is always registered, and the identity check runs at request time.
 * `callNotFound()` invokes the SAME not-found machinery Fastify would
 * invoke for a URL that was never a route at all, which is the only way to
 * make an authenticated, gated-out caller's response indistinguishable
 * from a 404 off a path that does not exist.
 *
 * What this does NOT do, and is not trying to: hide the route from an
 * UNAUTHENTICATED prober. requireSession runs first and answers 401 before
 * this function is ever reached, which a truly nonexistent path would not
 * do -- so anyone, authenticated or not, can tell /admin/ai-spend exists
 * by probing with no cookie at all. Closing that would mean running the
 * operator check BEFORE session auth, a real ordering change nobody asked
 * for, in exchange for hiding a property that leaks no data either way
 * (401 and 404 both reveal nothing about spend). The honest framing is
 * better than the trick: this is a GATE an operator passes, not a path an
 * attacker cannot find.
 */
function notFound(reply: FastifyReply): void {
  reply.callNotFound();
}

/** One priced group, as this route serializes it. Deliberately NOT a type
 * from packages/shared -- this is operator-only data and must never be
 * mistaken for a shape a user-facing client could also receive. */
interface AiSpendGroupBody {
  feature: string;
  model: string;
  calls: number;
  errorCalls: number;
  tokens: {
    input: number;
    output: number;
    cacheWrite: number;
    cacheRead: number;
  };
  /** null when pricing.ts has no entry for this model -- never 0. */
  costUsd: number | null;
  /** Where this model's price came from, and when it was read. null
   * exactly when costUsd is null. */
  priceSource: string | null;
}

interface AiSpendResponseBody {
  window: { from: string; to: string };
  feature: string | null;
  groups: AiSpendGroupBody[];
  totals: {
    calls: number;
    /** Sum of every PRICED group's cost. A floor, not a total, when
     * unpricedModels is non-empty. */
    pricedUsd: number;
    complete: boolean;
    unpricedModels: string[];
  };
  /** Printed, not just commented -- the epic's own acceptance criterion:
   * a model/price change or a prompt change must not silently invalidate
   * a historical figure. See usage-report.ts for the full argument behind
   * each string. */
  caveats: string[];
}

export function registerAiSpendRoutes(app: FastifyInstance): void {
  app.get<{ Querystring: AiSpendQuery }>(
    "/admin/ai-spend",
    { preHandler: requireSession },
    async (request, reply) => {
      // requireSession either populated this or already replied 401.
      const user = request.authUser as NonNullable<typeof request.authUser>;

      if (!isOperatorEmail(user.email)) {
        return notFound(reply);
      }

      const parsed = parseQuery(request.query);
      if (!parsed.ok) {
        return reply.code(400).send({ error: "invalid_query", message: parsed.message });
      }

      const groups = await readUsageGroupsReadOnly(
        getPool(),
        parsed.from,
        parsed.to,
        parsed.feature,
      );
      const summary = summarizeSpend(groups);

      const body: AiSpendResponseBody = {
        window: { from: parsed.from.toISOString(), to: parsed.to.toISOString() },
        feature: parsed.feature,
        groups: summary.priced.map(({ group, price, usd }) => ({
          feature: group.feature,
          model: group.model,
          calls: group.calls,
          errorCalls: group.errorCalls,
          tokens: {
            input: group.inputTokens,
            output: group.outputTokens,
            cacheWrite: group.cacheCreationInputTokens,
            cacheRead: group.cacheReadInputTokens,
          },
          costUsd: usd,
          priceSource: price?.source ?? null,
        })),
        totals: {
          calls: summary.totalCalls,
          pricedUsd: summary.pricedTotalUsd,
          complete: summary.unpriced.length === 0,
          unpricedModels: [...new Set(summary.unpriced.map((group) => group.model))],
        },
        caveats: [PRICE_TABLE_DATING_CAVEAT, PROMPT_VERSION_CAVEAT],
      };

      return reply.code(200).send(body);
    },
  );
}
