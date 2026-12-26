import Fastify from "fastify";
import { Pool } from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { SESSION_COOKIE_NAME } from "../src/auth/config.js";
import { generateToken, hashToken } from "../src/auth/tokens.js";
import { closePool, getPool } from "../src/db/client.js";
import { readPostgresConfig } from "../src/db/config.js";
import { createSession, createUser } from "../src/db/queries.js";
import { priceFor, usdForTokens } from "../src/integrations/anthropic/pricing.js";
import {
  PRICE_TABLE_DATING_CAVEAT,
  PROMPT_VERSION_CAVEAT,
  readUsageGroupsReadOnly,
} from "../src/integrations/anthropic/usage-report.js";
import { SCORING_MODEL } from "../src/matching/scoring.js";
import { truncateTestTables } from "./helpers/test-db-guard.js";

// --------------------------------------------------------------------------
// GET /admin/ai-spend (ticket 18aefc8, epic cc203ca) -- operator-only
// visibility into Anthropic spend, gated to one configured identity.
//
// Needs a REAL, MIGRATED Postgres (ai_usage_events exists, migration
// 1797600000000), same contract as test/db.test.ts -- see that file's
// header for setup.
// --------------------------------------------------------------------------

const pool = getPool();
const URL = "/admin/ai-spend";

beforeAll(async () => {
  try {
    await pool.query("SELECT 1 FROM ai_usage_events LIMIT 0");
  } catch (err) {
    throw new Error(
      `admin-ai-spend.test.ts needs a real, migrated Postgres: ${(err as Error).message}. Run "pnpm --filter @friendly-job-finder/api migrate:up" against it -- see test/db.test.ts's header.`,
    );
  }
});

/** Every test starts with OPERATOR_EMAIL UNSET -- the honest default on
 * every fresh clone and every friend's deployment. */
let savedOperatorEmail: string | undefined;

// Through a variable, not `delete process.env.OPERATOR_EMAIL` directly --
// same reasoning as test/auth.test.ts's OWNED_ENV_KEYS loop: `process.env.X
// = undefined` does NOT unset it (Node coerces to the string "undefined"),
// so `delete` is the only correct way to clear it, and biome's noDelete +
// useLiteralKeys only leave this spelling alone when the key is not a
// literal.
const OPERATOR_EMAIL_KEY = "OPERATOR_EMAIL";

beforeEach(async () => {
  savedOperatorEmail = process.env[OPERATOR_EMAIL_KEY];
  delete process.env[OPERATOR_EMAIL_KEY];
  await truncateTestTables(pool, ["users", "sessions", "ai_usage_events"]);
});

afterEach(() => {
  if (savedOperatorEmail === undefined) {
    delete process.env[OPERATOR_EMAIL_KEY];
  } else {
    process.env.OPERATOR_EMAIL = savedOperatorEmail;
  }
});

afterAll(async () => {
  await closePool();
});

async function signInAs(userId: string): Promise<string> {
  const token = generateToken();
  await createSession({
    userId,
    tokenHash: hashToken(token),
    expiresAt: new Date(Date.now() + 60_000),
  });
  return token;
}

/** Creates a signed-in user and returns their session cookie header. */
async function newSignedInUser(
  email: string,
): Promise<{ id: string; email: string; cookie: string }> {
  const user = await createUser(email);
  const token = await signInAs(user.id);
  return { id: user.id, email: user.email, cookie: `${SESSION_COOKIE_NAME}=${token}` };
}

async function insertUsageRow(overrides: {
  occurredAt?: Date;
  feature?: string;
  model?: string;
  inputTokens?: number;
  outputTokens?: number;
  cacheCreationInputTokens?: number;
  cacheReadInputTokens?: number;
}): Promise<void> {
  await pool.query(
    `INSERT INTO ai_usage_events
       (occurred_at, feature, model, outcome, error_name,
        input_tokens, output_tokens, cache_creation_input_tokens, cache_read_input_tokens)
     VALUES ($1, $2, $3, 'ok', NULL, $4, $5, $6, $7)`,
    [
      overrides.occurredAt ?? new Date(),
      overrides.feature ?? "match_scoring",
      overrides.model ?? SCORING_MODEL,
      overrides.inputTokens ?? 100,
      overrides.outputTokens ?? 50,
      overrides.cacheCreationInputTokens ?? 0,
      overrides.cacheReadInputTokens ?? 0,
    ],
  );
}

describe("GET /admin/ai-spend -- the operator gate", () => {
  it("404s when OPERATOR_EMAIL is unset, even for an authenticated user", async () => {
    const app = buildApp({ logger: false });
    const nicole = await newSignedInUser("nicole@example.com");

    const response = await app.inject({
      method: "GET",
      url: URL,
      headers: { cookie: nicole.cookie },
    });

    expect(response.statusCode).toBe(404);
    await app.close();
  });

  it("the 404 is BYTE-IDENTICAL to what Fastify itself would answer for this SAME path if it were never a route at all", async () => {
    // Fixed in review (opus, ticket 18aefc8): a hand-built
    // `reply.code(404).send()` is NOT Fastify's own "no such route" 404
    // (that one is JSON, `{"message":"Route GET:... not found",...}`), so
    // an authenticated, non-operator caller could tell this route EXISTS
    // from a genuinely nonexistent path by body shape alone. Fixed with
    // reply.callNotFound(), which invokes the exact same not-found
    // machinery Fastify uses for a path that was never registered --
    // proved here against a BARE Fastify instance (no plugins, no routes)
    // hit with the identical path, rather than against some OTHER path:
    // callNotFound()'s message embeds the REQUESTED path, so comparing
    // against a different path would never match even when this is fixed
    // correctly. This test is the one that would have caught the
    // regression -- the statusCode-only assertions above pass either way.
    const app = buildApp({ logger: false });
    const nicole = await newSignedInUser("nicole@example.com");
    const bareFastify = Fastify();

    try {
      const gated = await app.inject({
        method: "GET",
        url: URL,
        headers: { cookie: nicole.cookie },
      });
      const genuinelyUnregistered = await bareFastify.inject({ method: "GET", url: URL });

      expect(gated.statusCode).toBe(genuinelyUnregistered.statusCode);
      expect(gated.body).toBe(genuinelyUnregistered.body);
      expect(gated.headers["content-type"]).toBe(genuinelyUnregistered.headers["content-type"]);
    } finally {
      await app.close();
      await bareFastify.close();
    }
  });

  it("404s an authenticated request when OPERATOR_EMAIL names a DIFFERENT user", async () => {
    // The acceptance criterion this pins: the gate is IDENTITY-based, not
    // merely session-based. A valid, authenticated session alone must not
    // be enough -- only the one configured identity gets through.
    process.env.OPERATOR_EMAIL = "someone-else@example.com";
    const app = buildApp({ logger: false });
    const nicole = await newSignedInUser("nicole@example.com");

    const response = await app.inject({
      method: "GET",
      url: URL,
      headers: { cookie: nicole.cookie },
    });

    expect(response.statusCode).toBe(404);
    await app.close();
  });

  it("401s an unauthenticated request regardless of OPERATOR_EMAIL", async () => {
    process.env.OPERATOR_EMAIL = "nicole@example.com";
    const app = buildApp({ logger: false });

    const response = await app.inject({ method: "GET", url: URL });

    expect(response.statusCode).toBe(401);
    await app.close();
  });

  it("matches OPERATOR_EMAIL case- and whitespace-insensitively", async () => {
    process.env.OPERATOR_EMAIL = "  Nicole@Example.com  ";
    const app = buildApp({ logger: false });
    const nicole = await newSignedInUser("nicole@example.com");

    const response = await app.inject({
      method: "GET",
      url: URL,
      headers: { cookie: nicole.cookie },
    });

    expect(response.statusCode).toBe(200);
    await app.close();
  });
});

describe("GET /admin/ai-spend -- the report", () => {
  it("returns a feature not in any hardcoded list", async () => {
    // The acceptance criterion this pins: `feature` has no CHECK constraint
    // (migration 1797600000000's header) and AI_FEATURES (usage.ts) is a
    // TypeScript-only closed set -- nothing about the database or this
    // report may silently drop a label neither of those knows about yet.
    process.env.OPERATOR_EMAIL = "nicole@example.com";
    const app = buildApp({ logger: false });
    const nicole = await newSignedInUser("nicole@example.com");

    const unknownFeature = "totally_unprecedented_feature_label";
    await insertUsageRow({ feature: unknownFeature });

    const response = await app.inject({
      method: "GET",
      url: `${URL}?days=3650`,
      headers: { cookie: nicole.cookie },
    });

    expect(response.statusCode).toBe(200);
    const body = response.json();
    expect(body.groups.some((g: { feature: string }) => g.feature === unknownFeature)).toBe(true);
    await app.close();
  });

  it("computes cost from recorded tokens via pricing.ts, matching the same arithmetic exactly", async () => {
    process.env.OPERATOR_EMAIL = "nicole@example.com";
    const app = buildApp({ logger: false });
    const nicole = await newSignedInUser("nicole@example.com");

    await insertUsageRow({
      feature: "match_scoring",
      model: SCORING_MODEL,
      inputTokens: 1000,
      outputTokens: 500,
      cacheCreationInputTokens: 10,
      cacheReadInputTokens: 2000,
    });

    const response = await app.inject({
      method: "GET",
      url: `${URL}?days=3650`,
      headers: { cookie: nicole.cookie },
    });

    expect(response.statusCode).toBe(200);
    const body = response.json();
    const group = body.groups.find((g: { feature: string }) => g.feature === "match_scoring");
    expect(group).toBeDefined();

    const price = priceFor(SCORING_MODEL);
    if (price === null)
      throw new Error(`pricing.ts has no entry for ${SCORING_MODEL} -- fix the test fixture`);
    const expectedUsd = usdForTokens(
      {
        inputTokens: 1000,
        outputTokens: 500,
        cacheCreationInputTokens: 10,
        cacheReadInputTokens: 2000,
      },
      price,
    );
    expect(group.costUsd).toBeCloseTo(expectedUsd, 10);
    expect(group.priceSource).toBe(price.source);
  });

  it("reports an unpriced model's tokens without inventing a cost for it", async () => {
    process.env.OPERATOR_EMAIL = "nicole@example.com";
    const app = buildApp({ logger: false });
    const nicole = await newSignedInUser("nicole@example.com");

    const unknownModel = "claude-not-a-real-model-9-9";
    await insertUsageRow({ model: unknownModel });

    const response = await app.inject({
      method: "GET",
      url: `${URL}?days=3650`,
      headers: { cookie: nicole.cookie },
    });

    const body = response.json();
    const group = body.groups.find((g: { model: string }) => g.model === unknownModel);
    expect(group.costUsd).toBeNull();
    expect(group.priceSource).toBeNull();
    expect(body.totals.complete).toBe(false);
    expect(body.totals.unpricedModels).toContain(unknownModel);
    await app.close();
  });

  it("prints both honesty caveats verbatim, not only in a code comment", async () => {
    process.env.OPERATOR_EMAIL = "nicole@example.com";
    const app = buildApp({ logger: false });
    const nicole = await newSignedInUser("nicole@example.com");
    await insertUsageRow({});

    const response = await app.inject({
      method: "GET",
      url: URL,
      headers: { cookie: nicole.cookie },
    });

    const body = response.json();
    expect(body.caveats).toContain(PRICE_TABLE_DATING_CAVEAT);
    expect(body.caveats).toContain(PROMPT_VERSION_CAVEAT);
    await app.close();
  });

  it("never includes a stored dollar field -- costUsd is always derived", async () => {
    process.env.OPERATOR_EMAIL = "nicole@example.com";
    const app = buildApp({ logger: false });
    const nicole = await newSignedInUser("nicole@example.com");
    await insertUsageRow({});

    const response = await app.inject({
      method: "GET",
      url: URL,
      headers: { cookie: nicole.cookie },
    });

    // ai_usage_events itself has no dollar column (migration 1797600000000):
    // this is a structural guarantee, not just a convention, but the
    // response shape is asserted here too -- only `costUsd`, computed, ever
    // appears, never a raw passthrough of a stored money value.
    const body = response.json();
    for (const group of body.groups) {
      expect(typeof group.costUsd === "number" || group.costUsd === null).toBe(true);
      expect(group).not.toHaveProperty("storedCostUsd");
      expect(group).not.toHaveProperty("dollars");
    }
    await app.close();
  });

  it("400s on an unparseable since date", async () => {
    process.env.OPERATOR_EMAIL = "nicole@example.com";
    const app = buildApp({ logger: false });
    const nicole = await newSignedInUser("nicole@example.com");

    const response = await app.inject({
      method: "GET",
      url: `${URL}?since=not-a-date`,
      headers: { cookie: nicole.cookie },
    });

    expect(response.statusCode).toBe(400);
    await app.close();
  });

  it("400s when days and since are combined", async () => {
    process.env.OPERATOR_EMAIL = "nicole@example.com";
    const app = buildApp({ logger: false });
    const nicole = await newSignedInUser("nicole@example.com");

    const response = await app.inject({
      method: "GET",
      url: `${URL}?days=7&since=2026-01-01`,
      headers: { cookie: nicole.cookie },
    });

    expect(response.statusCode).toBe(400);
    await app.close();
  });

  it("filters by feature when asked", async () => {
    process.env.OPERATOR_EMAIL = "nicole@example.com";
    const app = buildApp({ logger: false });
    const nicole = await newSignedInUser("nicole@example.com");

    await insertUsageRow({ feature: "match_scoring" });
    await insertUsageRow({ feature: "resume_analysis" });

    const response = await app.inject({
      method: "GET",
      url: `${URL}?days=3650&feature=resume_analysis`,
      headers: { cookie: nicole.cookie },
    });

    const body = response.json();
    expect(body.groups.length).toBe(1);
    expect(body.groups[0].feature).toBe("resume_analysis");
    await app.close();
  });

  it("400s rather than 500s on an absurd days value, and does not reach the database", async () => {
    // The live regression (opus review, ticket 18aefc8): `?days=1e15`
    // passed `Number.isFinite && > 0`, produced an Invalid Date, and
    // Postgres rejected it with 22007 -- a 500 to the operator, and (see
    // the next test) a poisoned connection for whoever made the NEXT
    // request on the same pool. Rejected before the query now.
    process.env.OPERATOR_EMAIL = "nicole@example.com";
    const app = buildApp({ logger: false });
    const nicole = await newSignedInUser("nicole@example.com");

    const response = await app.inject({
      method: "GET",
      url: `${URL}?days=1e15`,
      headers: { cookie: nicole.cookie },
    });

    expect(response.statusCode).toBe(400);
    await app.close();
  });

  it("a mistyped query param never aborts the connection for the NEXT caller", async () => {
    // Reproduces the cross-user hazard directly against readUsageGroupsReadOnly,
    // bypassing parseQuery's validation on purpose: that validation (the
    // test above) closes the ONE input this review found, but the real
    // fix is that NO error inside this transaction -- a bad date, a
    // statement timeout, a deadlock -- may leave the connection ABORTED
    // when it goes back to the pool, because the next caller on that pool
    // could be anyone, including requireSession's own findSessionUser.
    //
    // `max: 1` makes this deterministic: with only one connection ever
    // possible, the query below CANNOT be dodging the poisoned client by
    // landing on a different idle one -- the reproduction the opus review
    // measured live (friend's unrelated /applications request 500ing
    // right after the operator's bad request) depended on exactly that
    // same-connection reuse, which an unbounded pool only sometimes gives
    // you.
    const soloPool = new Pool({ ...readPostgresConfig(), max: 1 });
    try {
      const invalidDate = new Date(Number.NaN);
      await expect(
        readUsageGroupsReadOnly(soloPool, invalidDate, new Date(), null),
      ).rejects.toThrow();

      // Before the fix: this fails with 25P02 "current transaction is
      // aborted" -- the exact error the friend's /applications request
      // got, on a completely unrelated query, on the SAME connection.
      const result = await soloPool.query("SELECT 1 AS ok");
      expect(result.rows[0].ok).toBe(1);
    } finally {
      await soloPool.end();
    }
  });
});
