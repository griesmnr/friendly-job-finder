// Ticket 75235c3: apps/api/src/server.ts reads process.env directly and
// never loads .env itself -- no dotenv import, no --env-file flag on the
// "dev" script (apps/api/package.json). Node's own --env-file flag, and
// every standard dotenv-style loader, deliberately refuse to override a
// variable that is already present in process.env. That means an ambient
// value exported into this container's shell at some earlier point --
// stale, blank, or simply wrong -- wins over .env forever, with no
// warning, every time the dev server restarts (found live: a stale,
// already-exported ANTHROPIC_API_KEY silently disabled resume analysis
// even though .env had a real key; USAJOBS_API_KEY/USAJOBS_USER_AGENT and
// POSTGRES_HOST had the identical problem).
//
// This module holds the pure merge logic -- parse .env's contents, then
// let every key .env defines win over whatever is already ambient -- so
// it's unit-testable without spawning a process or touching the real
// filesystem (see test/dev-env.test.ts). scripts/dev.ts is the thin I/O
// wrapper that actually reads the real .env and execs the real dev server
// with the result.
//
// Deliberately asymmetric: a key .env does NOT mention is left completely
// alone, whatever its ambient state (set, unset, blank). That preserves
// every existing "unset everywhere -> the app's own built-in default"
// contract -- e.g. disabledResumeAnalyzer
// (src/resumes/analysis.ts/src/integrations/anthropic/client.ts) when
// ANTHROPIC_API_KEY is genuinely absent from both .env and the ambient
// environment, not merely overridden-to-blank by this merge.
import { parseEnv } from "node:util";

export interface EnvMergeResult {
  /** Ambient env with every key `.env` defines overlaid on top of it. */
  env: NodeJS.ProcessEnv;
  /**
   * Keys where `.env` and the ambient environment disagreed before the
   * merge -- i.e. a stale/wrong ambient value that this merge just
   * corrected. scripts/dev.ts surfaces these as a startup warning so a
   * repeat of ticket 75235c3's incident is visible immediately instead of
   * requiring another live hand-debugging session.
   */
  overriddenKeys: string[];
}

export function mergeDotenvOverAmbient(
  dotenvFileContents: string,
  ambientEnv: NodeJS.ProcessEnv,
): EnvMergeResult {
  const fileValues = parseEnv(dotenvFileContents);
  const env: NodeJS.ProcessEnv = { ...ambientEnv };
  const overriddenKeys: string[] = [];

  for (const [key, fileValue] of Object.entries(fileValues)) {
    const ambientValue = ambientEnv[key];
    if (ambientValue !== undefined && ambientValue !== fileValue) {
      overriddenKeys.push(key);
    }
    env[key] = fileValue;
  }

  return { env, overriddenKeys };
}
