// apps/api's "dev" script (package.json) runs this instead of
// `tsx watch src/server.ts` directly.
//
// Why: see dev-env.ts's header and ticket 75235c3. In short, .env alone
// never wins over an already-set ambient env var -- not via Node's
// --env-file flag, not via any standard dotenv loader -- so a stale value
// exported into this (or any) shell at some earlier point silently shadows
// a correct .env forever. This wrapper parses .env itself and overlays it
// on top of process.env -- file wins, not ambient -- then hands off to the
// real dev server with that merged environment.
//
// It also rebuilds packages/shared before handing off (ticket a95ebc6).
// apps/api imports the BUILT packages/shared/dist/, not its source, so a
// merge that adds an export to packages/shared/src without anyone
// rebuilding leaves dist/ stale: the next time this dev server starts (or
// restarts -- see below), importing @friendly-job-finder/shared throws
// `SyntaxError: ... does not provide an export named '...'` and the API
// never boots, while Vite keeps serving the web app so the dashboard looks
// fine and every API call 502s through the proxy. Rebuilding shared here,
// synchronously, before every `pnpm dev` start, means a stale dist/ is
// fixed automatically rather than producing that error -- and if the
// rebuild itself fails (a real compile error in shared/src), it fails
// loudly, right here, naming packages/shared, instead of surfacing later
// as a confusing missing-export SyntaxError deep in apps/api's own code.
//
// This runs `tsc -p tsconfig.json` directly -- the emit step only, not
// packages/shared's own `build` script (`tsc -p tsconfig.json && tsc -p
// tsconfig.check.json`). The second half there is `noEmit` and exists only
// to typecheck src/index.test.ts (ticket 9ca9c30); it has zero effect on
// dist/ and zero effect on apps/api's runtime, so a type error in that
// test-only file has no business hard-blocking `pnpm dev`. Running the
// package's own `build` script here would do exactly that.
//
// This covers every explicit `pnpm dev` (re)start. It does NOT cover the
// moment in between: `tsx watch` restarts apps/api's own process on an
// apps/api/src change without re-running this wrapper, so if a merge lands
// on disk while this process is already running, that first in-place
// restart can still hit the stale-dist SyntaxError before you notice and
// restart `pnpm dev` by hand. See README.md's "Starting the two dev
// servers" section for the one-liner that avoids relying on that at all.
import { spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { mergeDotenvOverAmbient } from "./dev-env.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const apiRoot = path.resolve(here, "..");
// apps/api/scripts -> apps/api -> apps -> repo root.
const repoRoot = path.resolve(apiRoot, "..", "..");

const sharedBuild = spawnSync(
  "pnpm",
  ["--filter", "@friendly-job-finder/shared", "exec", "tsc", "-p", "tsconfig.json"],
  {
    cwd: repoRoot,
    stdio: "inherit",
  },
);
if (sharedBuild.error) {
  console.error(
    "[dev] failed to run 'pnpm --filter @friendly-job-finder/shared exec tsc -p tsconfig.json':",
    sharedBuild.error,
  );
  process.exit(1);
}
if (sharedBuild.status !== 0) {
  const outcome =
    sharedBuild.status !== null ? `exit ${sharedBuild.status}` : `signal ${sharedBuild.signal}`;
  const instruction =
    sharedBuild.status !== null
      ? "Fix the compile error above in packages/shared/src, then re-run pnpm dev."
      : "There is no compile error to fix -- the build process itself was killed (e.g. an OOM kill, or something sent it a signal). Re-run pnpm dev.";
  console.error(
    `[dev] packages/shared failed to build (${outcome}). apps/api imports packages/shared/dist/, which this step may have just rewritten even though it failed -- tsc's noEmitOnError isn't set here, so dist/ can be left holding the broken output rather than the last good build or nothing at all. ${instruction}`,
  );
  process.exit(1);
}

// apps/api has no .env of its own -- the real one lives at the repo root
// (see .env.example there) and is what docker-compose.yml's `dev` service
// loads via `env_file: - .env`. apps/api/scripts -> apps/api -> apps ->
// repo root.
const envPath = path.resolve(here, "../../../.env");

let env: NodeJS.ProcessEnv = process.env;

if (existsSync(envPath)) {
  const { env: merged, overriddenKeys } = mergeDotenvOverAmbient(
    readFileSync(envPath, "utf8"),
    process.env,
  );
  env = merged;
  if (overriddenKeys.length > 0) {
    console.warn(
      `[dev] .env overrode ${overriddenKeys.length} already-set ambient env var(s) that disagreed with it: ${overriddenKeys.join(", ")}. .env wins, per ticket 75235c3. If this is a surprise, something is exporting stale values into this shell/container from outside .env -- worth tracking down rather than ignoring.`,
    );
  }
} else {
  console.warn(`[dev] no .env found at ${envPath} -- starting with only the ambient environment.`);
}

const child = spawn("tsx", ["watch", "src/server.ts"], {
  cwd: apiRoot,
  env,
  stdio: "inherit",
});

child.on("exit", (code, signal) => {
  if (signal) {
    // Re-raising the signal on ourselves below would otherwise just invoke
    // our own SIGINT/SIGTERM listener (registered further down) again,
    // instead of falling through to Node's default handler -- which is
    // what actually terminates the process with the conventional
    // 128+signum exit code (130 for SIGINT, 143 for SIGTERM). Drop our
    // listener first so the re-raised signal behaves like an unhandled
    // one.
    process.removeAllListeners(signal);
    process.kill(process.pid, signal);
    return;
  }
  process.exit(code ?? 0);
});

child.on("error", (err) => {
  console.error("[dev] failed to start tsx watch:", err);
  process.exit(1);
});

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    child.kill(signal);
  });
}
