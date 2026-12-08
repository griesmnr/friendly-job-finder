import { execFileSync } from "node:child_process";

/** Placeholder reported when the git HEAD cannot be read (not a repo, git missing, ...). */
export const UNKNOWN_GIT_COMMIT = "unknown";

export type GitRevParse = () => string;

/**
 * Runs `git rev-parse --short HEAD` once and returns the trimmed SHA.
 * Never throws: any failure yields UNKNOWN_GIT_COMMIT, because this is an
 * operator diagnostic and must not be able to break /health.
 *
 * `run` is injectable so the fallback path can be tested without touching git.
 */
export function readGitCommit(run: GitRevParse = defaultGitRevParse): string {
  try {
    const sha = run().trim();
    return sha.length > 0 ? sha : UNKNOWN_GIT_COMMIT;
  } catch {
    return UNKNOWN_GIT_COMMIT;
  }
}

function defaultGitRevParse(): string {
  return execFileSync("git", ["rev-parse", "--short", "HEAD"], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
    timeout: 5_000,
  });
}

/** Captured once when this module first loads, i.e. at process boot. */
export const processStartedAt: string = new Date().toISOString();

/** Captured once at process boot; never re-run per request. */
export const processGitCommit: string = readGitCommit();
