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
import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { mergeDotenvOverAmbient } from "./dev-env.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const apiRoot = path.resolve(here, "..");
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
