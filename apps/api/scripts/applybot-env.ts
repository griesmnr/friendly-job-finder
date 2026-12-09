// Shared by the ApplyBot CLI scripts (ticket fb67794): overlay the repo
// root's .env onto process.env, .env winning -- the same rule
// scripts/dev.ts applies (ticket 75235c3), so these scripts talk to the
// same Postgres as `pnpm dev` without extra flags.
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { ChromiumSandboxMode } from "../src/applybot/browser-job.js";
import { mergeDotenvOverAmbient } from "./dev-env.js";

const here = path.dirname(fileURLToPath(import.meta.url));

export const API_ROOT = path.resolve(here, "..");

// Ticket 86d8cc7: this used to discard overriddenKeys entirely, so when
// .env overrode an already-correct ambient value (e.g. docker-compose.yml's
// in-container POSTGRES_HOST=postgres) these scripts merged silently --
// unlike scripts/dev.ts, which has warned on exactly this since 75235c3.
// Returning overriddenKeys lets each caller warn at parity with dev.ts.
//
// Also warns (same as dev.ts) when .env itself is missing, rather than
// silently falling back to the ambient environment alone -- true for
// EVERY worktree, since .env is gitignored and lives only at the repo's
// actual root (/workspace), not under .worktrees/<id>/.
export function loadDotenvIntoProcessEnv(): string[] {
  const envPath = path.resolve(here, "../../../.env");
  if (!existsSync(envPath)) {
    console.warn(
      `[applybot] no .env found at ${envPath} -- starting with only the ambient environment.`,
    );
    return [];
  }
  const { env, overriddenKeys } = mergeDotenvOverAmbient(
    readFileSync(envPath, "utf8"),
    process.env,
  );
  Object.assign(process.env, env);
  return overriddenKeys;
}

// Shared warning text, worded to match scripts/dev.ts's existing one so the
// two are recognizably the same check.
export function warnOnOverriddenKeys(overriddenKeys: string[]): void {
  if (overriddenKeys.length === 0) {
    return;
  }
  console.warn(
    `[applybot] .env overrode ${overriddenKeys.length} already-set ambient env var(s) that disagreed with it: ${overriddenKeys.join(", ")}. .env wins, per ticket 75235c3. If this is a surprise, something is exporting stale values into this shell/container from outside .env -- worth tracking down rather than ignoring.`,
  );
}

// APPLYBOT_CHROMIUM_SANDBOX (ticket 88c8cc0): unset/"required" keeps
// Chromium's sandbox on (and verified); only the exact string
// "disabled-unsafe" turns it off. Anything else is an error, not a guess:
// a typo like "off" must not quietly mean either one.
export function parseChromiumSandboxMode(raw: string | undefined): ChromiumSandboxMode {
  const trimmed = raw?.trim() ?? "";
  if (trimmed === "" || trimmed === "required") {
    return "required";
  }
  if (trimmed === "disabled-unsafe") {
    return "disabled-unsafe";
  }
  throw new Error(
    `APPLYBOT_CHROMIUM_SANDBOX must be "required" (the default) or "disabled-unsafe", not ${JSON.stringify(raw)}`,
  );
}

export const DEFAULT_APPLYBOT_CONCURRENCY = 2;

// APPLYBOT_CONCURRENCY must be a positive integer. Anything else (unset,
// empty, non-numeric, 0, negative, fractional) falls back to the default:
// a bare Number() would turn "abc" into NaN (unbounded -- `size >= NaN` is
// never true) and "0" into a loop that never claims a job.
export function parseConcurrency(raw: string | undefined): number {
  const trimmed = raw?.trim() ?? "";
  if (!/^[0-9]+$/.test(trimmed)) {
    return DEFAULT_APPLYBOT_CONCURRENCY;
  }
  const n = Number(trimmed);
  return Number.isSafeInteger(n) && n >= 1 ? n : DEFAULT_APPLYBOT_CONCURRENCY;
}
