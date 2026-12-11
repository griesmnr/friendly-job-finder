import { randomUUID } from "node:crypto";
import { readdirSync } from "node:fs";
import { runner } from "node-pg-migrate";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { closePool, getPool } from "../src/db/client.js";
import { readPostgresConfig } from "../src/db/config.js";

// --------------------------------------------------------------------------
// Round-trips ticket 838fca8's migration,
//   1797600000000_create-ai-usage-events
// in a throwaway schema. Same approach and reasoning as
// test/migrate-salary-ask-choice.test.ts: never touches `public`, and
// skipped once a newer migration exists, because rolling back an interior
// migration breaks node-pg-migrate's order check (see test/migrate.test.ts's
// header for the full story).
//
// What it checks beyond "the DDL runs": the four token columns exist
// SEPARATELY (collapsing them is what makes a token count unpriceable),
// every CHECK actually rejects what it claims to, `feature` is deliberately
// NOT restricted to a value list, there is no dollar column, and down()
// really removes the table.
// --------------------------------------------------------------------------

const THIS_TICKETS_MIGRATIONS = ["1797600000000_create-ai-usage-events.ts"];
const MIGRATIONS_DIR = new URL("../migrations", import.meta.url).pathname;
const TEMP_SCHEMA = `migrate_test_${randomUUID().replaceAll("-", "_")}`;

const pool = getPool();

function migrationFilesInOrder(): string[] {
  return readdirSync(MIGRATIONS_DIR)
    .filter((name) => /^\d+_.+\.ts$/.test(name))
    .sort((a, b) => Number(a.split("_")[0]) - Number(b.split("_")[0]));
}

function areTheseTheNewestMigrations(): boolean {
  return (
    JSON.stringify(migrationFilesInOrder().slice(-THIS_TICKETS_MIGRATIONS.length)) ===
    JSON.stringify(THIS_TICKETS_MIGRATIONS)
  );
}

function migrate(direction: "up" | "down", opts: { count?: number } = {}): Promise<unknown> {
  return runner({
    databaseUrl: readPostgresConfig(),
    dir: MIGRATIONS_DIR,
    migrationsTable: "pgmigrations",
    schema: TEMP_SCHEMA,
    createSchema: true,
    direction,
    singleTransaction: true,
    verbose: false,
    log: () => {},
    ...opts,
  });
}

const s = `"${TEMP_SCHEMA}"`;

async function columnNames(): Promise<string[]> {
  const result = await pool.query<{ column_name: string }>(
    "SELECT column_name FROM information_schema.columns WHERE table_schema = $1 AND table_name = 'ai_usage_events' ORDER BY column_name",
    [TEMP_SCHEMA],
  );
  return result.rows.map((row) => row.column_name);
}

async function tableExists(): Promise<boolean> {
  const result = await pool.query<{ count: string }>(
    "SELECT count(*) AS count FROM information_schema.tables WHERE table_schema = $1 AND table_name = 'ai_usage_events'",
    [TEMP_SCHEMA],
  );
  return Number(result.rows[0].count) === 1;
}

async function insert(values: Record<string, unknown>): Promise<void> {
  const row: Record<string, unknown> = {
    feature: "match_scoring",
    model: "claude-sonnet-5-5",
    outcome: "ok",
    input_tokens: 1,
    output_tokens: 2,
    cache_creation_input_tokens: 3,
    cache_read_input_tokens: 4,
    ...values,
  };
  const columns = Object.keys(row);
  await pool.query(
    `INSERT INTO ${s}.ai_usage_events (${columns.join(", ")}) VALUES (${columns
      .map((_, index) => `$${index + 1}`)
      .join(", ")})`,
    columns.map((column) => row[column]),
  );
}

beforeAll(async () => {
  await pool.query("SELECT 1");
});

afterAll(async () => {
  await pool.query(`DROP SCHEMA IF EXISTS ${s} CASCADE`);
  await closePool();
});

describe("create-ai-usage-events migration (ticket 838fca8)", () => {
  it.skipIf(!areTheseTheNewestMigrations())(
    "creates ai_usage_events with four separate token columns and no dollar column, enforces its CHECKs, and rolls back down -- skipped once a newer migration exists (see test/migrate.test.ts for why)",
    async () => {
      await migrate("up", {
        count: migrationFilesInOrder().length - THIS_TICKETS_MIGRATIONS.length,
      });
      expect(await tableExists()).toBe(false);

      await migrate("up", { count: 1 });
      expect(await columnNames()).toEqual([
        "cache_creation_input_tokens",
        "cache_read_input_tokens",
        "error_name",
        "feature",
        "id",
        "input_tokens",
        "model",
        "occurred_at",
        "outcome",
        "output_tokens",
      ]);

      // THE FOUR TOKEN KINDS STAY SEPARATE, and nothing stores dollars --
      // the two properties the epic's "cost must be derived" rule rests on.
      const columns = await columnNames();
      for (const money of ["cost", "cost_usd", "usd", "dollars", "price"]) {
        expect(columns).not.toContain(money);
      }

      // A plain, well-formed row.
      await insert({});
      const stored = await pool.query<{
        feature: string;
        model: string;
        outcome: string;
        error_name: string | null;
        input_tokens: number;
        output_tokens: number;
        cache_creation_input_tokens: number;
        cache_read_input_tokens: number;
        occurred_at: Date;
      }>(`SELECT * FROM ${s}.ai_usage_events`);
      expect(stored.rows).toHaveLength(1);
      expect(stored.rows[0]).toMatchObject({
        feature: "match_scoring",
        model: "claude-sonnet-5-5",
        outcome: "ok",
        error_name: null,
        input_tokens: 1,
        output_tokens: 2,
        cache_creation_input_tokens: 3,
        cache_read_input_tokens: 4,
      });
      // occurred_at defaults, so a recorder that somehow omits it still
      // produces a usable row rather than a 23502.
      expect(stored.rows[0].occurred_at).toBeInstanceOf(Date);

      // An error row: zero tokens, with the error's class name.
      await insert({
        outcome: "error",
        error_name: "APIConnectionTimeoutError",
        input_tokens: 0,
        output_tokens: 0,
        cache_creation_input_tokens: 0,
        cache_read_input_tokens: 0,
      });

      // `feature` IS DELIBERATELY NOT RESTRICTED to a value list: the first
      // call from a future feature (ApplyBot's field mapping) must record,
      // not raise 23514 into a recorder that swallows it. The closed set
      // lives in TypeScript instead.
      await insert({ feature: "applybot_field_mapping" });

      // ...but an empty label is still a bug.
      await expect(insert({ feature: "   " })).rejects.toThrow(/ai_usage_events_feature_check/);
      await expect(insert({ model: "" })).rejects.toThrow(/ai_usage_events_model_check/);

      // outcome is a closed set, in SQL: there is no third state.
      await expect(insert({ outcome: "maybe" })).rejects.toThrow(/outcome/);

      // A successful call may not carry an error name...
      await expect(insert({ outcome: "ok", error_name: "Error" })).rejects.toThrow(
        /ai_usage_events_error_name_requires_error/,
      );
      // ...while a FAILED call with no readable name is allowed, because the
      // alternative is a row the recorder silently drops.
      await insert({ outcome: "error", error_name: null });

      // Negative counts cannot exist.
      for (const column of [
        "input_tokens",
        "output_tokens",
        "cache_creation_input_tokens",
        "cache_read_input_tokens",
      ]) {
        await expect(insert({ [column]: -1 })).rejects.toThrow(new RegExp(column));
      }

      // Both reporting indexes exist: one for a time window, one for
      // feature-over-time.
      const indexes = await pool.query<{ indexdef: string }>(
        "SELECT indexdef FROM pg_indexes WHERE schemaname = $1 AND tablename = 'ai_usage_events' ORDER BY indexname",
        [TEMP_SCHEMA],
      );
      const defs = indexes.rows.map((row) => row.indexdef).join("\n");
      expect(defs).toMatch(/\(occurred_at DESC\)/);
      expect(defs).toMatch(/\(feature, occurred_at DESC\)/);

      await migrate("down", { count: 1 });
      expect(await tableExists()).toBe(false);

      // Re-applies cleanly, so a down/up cycle is not a one-way door.
      await migrate("up", { count: 1 });
      expect(await tableExists()).toBe(true);
    },
  );
});
