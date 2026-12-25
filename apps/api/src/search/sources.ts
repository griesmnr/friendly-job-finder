import type { DataSourceId } from "@friendly-job-finder/shared";
import { createAshbySourceFromEnv } from "../sources/ashby.js";
import { createGreenhouseSourceFromEnv } from "../sources/greenhouse.js";
import { createHimalayasSourceFromEnv } from "../sources/himalayas.js";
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
 * Each of the original 8 adapters' own createXSourceFromEnv() (tickets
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
 * A 9th source, himalayas (ticket 865a655), was added to this same
 * function with a DIFFERENT story -- its createXSourceFromEnv() never
 * throws at all, so it is unconditionally present rather than
 * conditionally absent. See that source's own call site below for why.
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
  // writing out all 9 keeps the id a source is stored under directly next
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
  // himalayas (ticket 865a655): REGISTRATION DECISION, ARGUED. Every one
  // of the 8 sources above is "absent from the registry unless
  // configured" -- trySource leaves a source out when its own
  // createXSourceFromEnv() throws because some required env var is unset.
  // Himalayas has no required env var at all: createHimalayasSourceFromEnv
  // (himalayas.ts) never throws, since its one env var
  // (HIMALAYAS_API_KEY) is entirely optional and only raises the rate
  // limit -- see that file's own doc comment. So trySource here can never
  // actually catch anything for this one source; it is kept anyway, for
  // two reasons: (1) consistency -- every source is registered through the
  // same one-line call shape, so a reader scanning this function sees one
  // pattern, not eight sources following a contract and a ninth following
  // a special case; and (2) it preserves the EXISTING "absent iff
  // construction fails" contract vacuously rather than replacing it with a
  // different one -- construction for this source simply never fails,
  // which is a true, honest fact about it, not a gate being removed. This
  // is CONFIGURATION (whether a free HIMALAYAS_API_KEY is set), not a
  // feature flag guarding half-built UI -- see CLAUDE.md's "Feature Flags:
  // only when Nicole asks" and the ticket's own explicit instruction not
  // to add anything flag-shaped here.
  //
  // THE CONSEQUENCE OF THIS CHOICE, STATED PLAINLY SO IT IS NOT DISCOVERED
  // LATER: himalayas is registered and READY TO RUN the moment this
  // merges -- there is no env var a deploy can leave unset to keep it
  // dormant the way every other source's board-token/company-slug
  // variable does. The only thing standing between "registered" and "a
  // real search actually fetches Himalayas postings" is a user's own
  // saved `dataSources` preference (src/search/run.ts only calls a
  // registered source that preference also names) -- so it stays inert
  // for every existing user until someone actually checks the "Himalayas"
  // box on the preferences page. But Himalayas' own terms require VISIBLE
  // credit on a displayed listing (see himalayas.ts's "ATTRIBUTION IS
  // STILL OWED" note and NormalizedJob.requiredAttribution), and that
  // credit is not rendered anywhere in this app yet -- createApplicationFromSearch
  // (src/search/run.ts) stores only company/role/jobUrl and reads nothing
  // off requiredAttribution. So the FIRST real person (Nicole included)
  // who selects "himalayas" in their search preferences before the
  // attribution UI ticket ships will have this app create real,
  // user-visible Application rows sourced from Himalayas with no on-screen
  // credit next to them -- a real terms gap, not a hypothetical one. This
  // ticket does not add a gate to prevent that (see the paragraph above),
  // so whoever reviews this merge, and Nicole herself, should treat
  // selecting Himalayas before that UI ticket lands as a deliberate,
  // informed choice, not an accident this code silently protects against.
  trySource(sources, "himalayas", () => createHimalayasSourceFromEnv(env));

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
