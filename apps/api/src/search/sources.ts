import type { DataSourceId } from "@friendly-job-finder/shared";
import { createAshbySourceFromEnv } from "../sources/ashby.js";
import { createGreenhouseSourceFromEnv } from "../sources/greenhouse.js";
import { createLeverSourceFromEnv } from "../sources/lever.js";
import { createRecruiteeSourceFromEnv } from "../sources/recruitee.js";
import { createRipplingSourceFromEnv } from "../sources/rippling.js";
import { createSmartRecruitersSourceFromEnv } from "../sources/smartrecruiters.js";
import type { JobSource } from "../sources/types.js";
import { createUsajobsSourceFromEnv } from "../sources/usajobs.js";
import { createWorkableSourceFromEnv } from "../sources/workable.js";

/**
 * Builds the REAL job-source registry live search runs against, from the
 * GREENHOUSE_BOARD_TOKENS/LEVER_COMPANIES/... env vars .env.example
 * documents (ticket 395fabc). src/server.ts is the only caller; every
 * test and `buildApp()`'s own default pass an explicit (usually empty or
 * fake-backed) registry instead -- see src/app.ts's BuildAppOptions.
 *
 * Each of the 8 adapters' own createXSourceFromEnv() (tickets
 * fdb379a/aa5723b/3d1b356/b55d61f) was built FAIL-LAZILY: it throws the
 * moment it's actually called with that source's env var(s) unset or
 * invalid, by design (see e.g. usajobs.ts's "lazy-fail contract" tests) --
 * none of them read process.env or fail at import time. This function is
 * what turns "throws when called" into "simply absent from the
 * registry": a source with no configuration is not a startup error, the
 * same non-fatal "feature present but nothing configured yet" contract
 * src/resumes/analysis.ts's disabledResumeAnalyzer and src/server.ts's
 * `anthropicClient === null` branch already use. runJobSearch already
 * handles a selected-but-unconfigured source correctly (recorded as that
 * source's failure, every other source unaffected -- see its "no adapter
 * configured" case), so an empty or partial registry here is always a
 * safe, if less useful, result.
 *
 * Returns a plain object, not a class: nothing here needs to be built
 * more than once per process, and src/server.ts calls this exactly once
 * at boot.
 */
export function createConfiguredSources(
  env: NodeJS.ProcessEnv = process.env,
): Partial<Record<DataSourceId, JobSource>> {
  const sources: Partial<Record<DataSourceId, JobSource>> = {};

  // One try/catch per source, not a shared loop over a list of factories:
  // each createXSourceFromEnv has its own parameter list and its own
  // thrown-error shape (UsajobsNotConfiguredError vs. a plain Error), and
  // writing out all 8 keeps the id a source is stored under directly next
  // to the call that produces it -- a typo in the key would otherwise
  // silently mismatch what JobSource.dataSource itself reports.
  trySource(sources, "greenhouse", () => createGreenhouseSourceFromEnv(env));
  trySource(sources, "lever", () => createLeverSourceFromEnv(env));
  trySource(sources, "ashby", () => createAshbySourceFromEnv(env));
  trySource(sources, "smartrecruiters", () => createSmartRecruitersSourceFromEnv(env));
  trySource(sources, "rippling", () => createRipplingSourceFromEnv(env));
  trySource(sources, "recruitee", () => createRecruiteeSourceFromEnv(env));
  trySource(sources, "workable", () => createWorkableSourceFromEnv(env));
  trySource(sources, "usajobs", () => createUsajobsSourceFromEnv(env));

  return sources;
}

/**
 * One source's missing-or-invalid configuration is that source's problem
 * only: it is left out of the registry rather than this whole function
 * (and so every OTHER, correctly-configured source) failing. Mirrors
 * runJobSearch's own "one source's failure never blocks the rest" policy,
 * one step earlier, at registry-build time instead of fetch time.
 */
function trySource(
  sources: Partial<Record<DataSourceId, JobSource>>,
  id: DataSourceId,
  create: () => JobSource,
): void {
  try {
    sources[id] = create();
  } catch {
    // Not configured (or misconfigured) -- left absent. src/server.ts
    // logs which ids ended up present/absent after calling this; nothing
    // here has a logger of its own to keep this a plain, easily
    // unit-testable function (see test/search-sources.test.ts).
  }
}
