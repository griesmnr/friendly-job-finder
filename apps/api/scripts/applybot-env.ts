// Shared by the ApplyBot CLI scripts (ticket fb67794): overlay the repo
// root's .env onto process.env, .env winning -- the same rule
// scripts/dev.ts applies (ticket 75235c3), so these scripts talk to the
// same Postgres as `pnpm dev` without extra flags.
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { mergeDotenvOverAmbient } from "./dev-env.js";

const here = path.dirname(fileURLToPath(import.meta.url));

export const API_ROOT = path.resolve(here, "..");

export function loadDotenvIntoProcessEnv(): void {
  const envPath = path.resolve(here, "../../../.env");
  if (!existsSync(envPath)) {
    return;
  }
  const { env } = mergeDotenvOverAmbient(readFileSync(envPath, "utf8"), process.env);
  Object.assign(process.env, env);
}
