import {
  APPLICATION_STATUSES,
  type ApplicationApplyBotJobResponse,
  type ApplicationApplyBotOutcomeResponse,
  type ApplicationResponse,
  type ApplicationStatus,
  type ApplicationStatusEventResponse,
  type ApplicationsPagination,
  type DataSourceId,
  type SearchRunSummaryResponse,
} from "@friendly-job-finder/shared";
import { motion } from "framer-motion";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { ErrorBoundary } from "@/components/ErrorBoundary";
import { ApplyBotHeldSessionView } from "@/components/dashboard/ApplyBotHeldSessionView";
import { ApplyBotNeedsInputSection } from "@/components/dashboard/ApplyBotNeedsInputSection";
import { EmailToolsSection } from "@/components/dashboard/EmailToolsSection";
import { JobDescriptionDialog } from "@/components/dashboard/JobDescriptionDialog";
import { RecruiterOutreachPane } from "@/components/dashboard/RecruiterOutreachPane";
import { ResumeScoreBars } from "@/components/dashboard/ResumeScoreBars";
import {
  StatusFilterPills,
  type StatusFilterValue,
} from "@/components/dashboard/StatusFilterPills";
import { TailoredResumeDialog } from "@/components/dashboard/TailoredResumeDialog";
import { STATUS_ROW_ACCENT_CLASS } from "@/components/dashboard/statusVisuals";
import { Badge, type BadgeProps } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardTitle } from "@/components/ui/card";
import {
  type TailoredResumeResponseDto,
  dismissApplicationPreferencesNudge,
  enqueueApplyBotJob,
  getApplicationPreferences,
  getApplicationPreferencesNudgeDismissed,
  getApplyBotQueueStatus,
  getPreferences,
  getSearchStatus,
  getSession,
  getTailoredResume,
  listApplications,
  markNotInterested,
  recordPostingClick,
  runSearchNow,
  tailoredResumeFileUrl,
} from "@/lib/api";
import { deriveDisplayName } from "@/lib/displayName";
import { APPLYBOT_UI_ENABLED } from "@/lib/features";
import { getTimeOfDayGreeting } from "@/lib/greeting";
import { Link, navigate } from "@/lib/router";
import { roleLabel } from "@/lib/unknownRole";
import { cn } from "@/lib/utils";
import { DATA_SOURCE_LABELS, FIRST_SEARCH_PREFS_SAVE_FLAG } from "@/pages/PreferencesPage";

type LoadState = "loading" | "redirecting" | "error" | "loaded";

/**
 * "score" (best-match-first) is the default (see the `sortOrder` state's
 * own comment) -- "recent" keeps this page's pre-existing behavior
 * (whatever relative order the applications already arrived in from GET
 * /applications, newest-created first) for a user who prefers that.
 */
type SortOrder = "score" | "recent";

/**
 * Orders two applications by bestMatchScore, best (highest) first, for the
 * "score" SortOrder. `null` (no checked resume has scored this job yet, or
 * scoring stayed disabled/failed -- see ApplicationResponse's own doc
 * comment in packages/shared) always sinks below every real score,
 * including 0 -- matchScore's valid range is 0-100, so a plain
 * falsy/missing check would wrongly treat a real low score the same as
 * "pending." Two pending rows, or two equal real scores, compare equal
 * here -- Array.prototype.sort has been a stable sort since ES2019 (true
 * in Node 22 and every evergreen browser this app targets), so ties keep
 * their relative order from whatever the caller's own comparison (e.g.
 * backlog-first) already gave them, rather than this function having to
 * re-derive a tiebreaker.
 *
 * This mirrors (does not reimplement) GET /applications?sort=best_match's
 * own `max() ... NULLS LAST` ordering (epic 2876bb5 decision 3) -- the
 * page fetches every application once with `listApplications()` and keeps
 * the "Best match"/"Newest" toggle instant by re-sorting the already-
 * fetched list client-side rather than refetching, so this comparator has
 * to exist; what it must NOT do, per ticket 5326e01, is re-derive "which
 * score is best" itself. It reads `bestMatchScore`, which the server
 * already computed as the max across the user's checked resumes -- it
 * does not scan `resumeScores` to find that max on its own.
 */
function compareByBestMatchScore(a: number | null, b: number | null): number {
  if (a === null && b === null) return 0;
  if (a === null) return 1;
  if (b === null) return -1;
  return b - a;
}

/**
 * Two-option toggle between the two SortOrder values -- same "real
 * <button> wrapping styling, aria-pressed carries the selected state"
 * pattern StatusFilterPills (components/dashboard/StatusFilterPills.tsx)
 * already established for this page's status pills, kept local to this
 * file rather than factored out alongside that component: unlike the
 * status pills, this toggle has no per-status color/count data to look
 * up, so there's nothing shared worth a common abstraction yet.
 */
function SortOrderToggle({
  active,
  onChange,
}: {
  active: SortOrder;
  onChange: (value: SortOrder) => void;
}) {
  const options: Array<{ value: SortOrder; label: string; testId: string }> = [
    { value: "score", label: "Best match", testId: "sort-order-score" },
    { value: "recent", label: "Newest", testId: "sort-order-recent" },
  ];
  return (
    <div
      data-testid="sort-order-toggle"
      className="flex items-center gap-2 text-xs text-muted-foreground"
    >
      <span className="font-medium">Sort:</span>
      <div className="flex items-center gap-1">
        {options.map((option) => {
          const isActive = active === option.value;
          return (
            <button
              key={option.value}
              type="button"
              data-testid={option.testId}
              aria-pressed={isActive}
              onClick={() => onChange(option.value)}
              className={cn(
                "inline-flex items-center rounded-full px-2.5 py-0.5 text-xs font-semibold whitespace-nowrap transition",
                isActive
                  ? "bg-foreground text-background"
                  : "bg-secondary text-secondary-foreground hover:bg-secondary/80",
              )}
            >
              {option.label}
            </button>
          );
        })}
      </div>
    </div>
  );
}

/**
 * How long to wait between each re-poll of GET /search/status while a run
 * is in progress (ticket 8d8d3d1). Same bounded-RETRY structure as
 * PreferencesPage's SUGGESTION_RETRY_DELAYS_MS (first check happens
 * immediately, with no delay -- see pollSearchStatus below -- then each
 * subsequent check waits this array's next entry; stops the moment the
 * run completes, on any fetch failure, or once the schedule runs out,
 * whichever comes first) -- but no longer the same SHAPE: ticket 4c74773
 * retimed Preferences' array to a flat ~2s cadence (it was a genuine
 * backoff before that), while this array is still one. Sums to ~97s
 * rather than Preferences' ~42s: a
 * live search run fans out across up to 8 external job-board adapters
 * (DATA_SOURCE_IDS) sequentially within runJobSearch, not one Claude call
 * over a single resume, so it's reasonable for it to take meaningfully
 * longer. Exported for tests.
 */
export const SEARCH_STATUS_POLL_DELAYS_MS: readonly number[] = [
  1000, 2000, 3000, 5000, 5000, 8000, 8000, 10000, 15000, 15000, 20000,
];

/**
 * Cadence (ticket da2262c) for the periodic application-list refetch that
 * runs ALONGSIDE the existing GET /search/status poll loop above, while a
 * run is confirmed still in progress -- see `pollSearchStatus`'s own
 * "attempt > 0" / "attempt % ... === 0" check for where this is used.
 * b9d0e1c's backend writes each data source's results to the database as
 * soon as THAT source finishes, not the whole run -- so refetching
 * `applications` only once, at completion (the pre-existing behavior this
 * ticket is adding to, not replacing), means a user watching the dashboard
 * during a long run sees nothing appear until the very end even though
 * some of it was already sitting in the database minutes earlier.
 *
 * Deliberately every OTHER poll tick, not every tick: SEARCH_STATUS_POLL_DELAYS_MS's
 * own early entries (1s, 2s, 3s) are tight enough that refetching
 * `applications` on every single one of them risks visible list
 * flicker/jank for no real benefit -- a source fetch taking a few seconds
 * is not going to produce new rows between two 1-second-apart checks.
 * Halving the rate keeps the refetch cadence a bit LOOSER than the status
 * poll's own (matching the ticket's "similar or slightly longer interval"
 * guidance) while still growing alongside it as the schedule backs off.
 */
const APPLICATIONS_REFETCH_EVERY_N_POLLS = 2;

/**
 * The identity of every (application, resume) pair in `apps` that is
 * checked for scoring but still waiting on a score (ticket 8535a56;
 * `outstandingScoreKeys`'s return value, not just its size, became
 * load-bearing in the second review round -- see `scorePollEpisodeKeysRef`'s
 * own doc comment for why). Each key is `${application.id}\0${score.resumeId}`
 * -- `\0` can't appear in either id (both are server-generated UUIDs), so
 * this can't collide two distinct pairs into the same key the way a plain
 * `+`/`-` join risks if either id ever contained the separator.
 *
 * Reads `matchScore`, never `scoredAt`, for the exact same reason every
 * other reader of ApplicationResumeScoreResponse does -- see that type's
 * own doc comment in packages/shared: `matchScore` is 0-100 OR `null`,
 * and 0 is a real, valid score that must never be treated the same as
 * "not scored yet."
 *
 * THIS is the signal this ticket polls on, deliberately NOT "is a search
 * run in progress" (`searchPolling`/`pollSearchStatus`'s own, separate
 * condition, scoped to da2262c/b9d0e1c and untouched by this ticket).
 * Scoring is an asynchronous process that outlives the run that created
 * these rows -- it keeps writing `matchScore`/`scoredAt` long after
 * `pollSearchStatus`'s own loop has already stopped, per this ticket's
 * dogfooding evidence (24s of scores landing after the dashboard's last
 * refetch, nothing polling again for 7 minutes) -- so "has every checked
 * pair been scored" has to be its own, independently-computed condition,
 * checked against whatever `applications` currently holds, not derived
 * from the search-run machinery at all.
 *
 * An application with an EMPTY `resumeScores` (nothing checked for
 * scoring) contributes no keys -- there is nothing to wait for.
 *
 * `application.resumeScores ?? []` (not a direct read): this runs over
 * every row in `applications` unconditionally, OUTSIDE any per-row
 * ErrorBoundary (ticket 60ddc47's own guard against exactly this class of
 * problem, which only wraps each row's RENDER). A single malformed row
 * from the API (missing/non-array `resumeScores`) must not throw here
 * and take down the whole poll-starting effect -- and, via the uncaught
 * promise rejection that would follow, the page itself -- just because
 * this function iterates ahead of where that boundary applies. Treated
 * as "contributes nothing" for that one row rather than crashing;
 * ApplicationRow's own render-time guard is still what actually surfaces
 * the problem to the user.
 */
function outstandingScoreKeys(apps: readonly ApplicationResponse[]): Set<string> {
  const keys = new Set<string>();
  for (const application of apps) {
    // Ticket 6b20ce5: an application with no posting snapshot
    // (`hasPosting: false`) can never be scored at all -- sweepMissingScores'
    // own query INNER JOINs application_postings (see
    // findUnscoredScorePairsForUser in apps/api/src/db/queries.ts) -- so
    // every entry its `resumeScores` holds is PERMANENTLY null, never
    // merely pending. Counting it as "outstanding" here would arm (and
    // eventually stall) a polling episode that was never going to
    // resolve, which is the same never-finishing shape this ticket
    // closes on the card itself (see ResumeScoreBars' own doc comment) --
    // just reached through the polling loop instead of the render.
    if (!application.hasPosting) continue;
    for (const score of application.resumeScores ?? []) {
      if (score.matchScore === null) {
        keys.add(`${application.id}\0${score.resumeId}`);
      }
    }
  }
  return keys;
}

/**
 * Whether ANY application in `apps` has at least one checked-resume pair
 * that is still waiting to be scored -- derived from
 * `outstandingScoreKeys` rather than re-walking `apps` itself, so there
 * is exactly one place that decides what counts as "outstanding."
 */
function hasOutstandingScores(apps: readonly ApplicationResponse[]): boolean {
  return outstandingScoreKeys(apps).size > 0;
}

/**
 * Whether ANY application in `apps` has a real (non-null) `bestMatchScore`
 * -- ticket 00dbaee's "wholesale" signal. A dashboard where EVERY
 * application is still null (the state right after a rescore-forcing
 * migration, or for a user who has checked resumes but never run a
 * search) is a genuinely different situation from one where most
 * applications are already scored and only a few new pairs are pending --
 * see `noScoreAndNoSweep`'s own doc comment in the component below for
 * why only the first of those gets the new, more confident copy.
 */
function hasAnyRealScore(apps: readonly ApplicationResponse[]): boolean {
  return apps.some((application) => application.bestMatchScore !== null);
}

/**
 * Ticket c5a5100. The specific reason "Run search now" is disabled --
 * names whichever list (or both) is empty, rather than a single generic
 * "preferences incomplete" line, per the ticket's explicit "must not be
 * fixed by halves" requirement covering titleInclude and dataSources as
 * two independent cases. Exported for tests.
 */
export function searchPreferencesMissingReason(missing: {
  titles: boolean;
  sources: boolean;
}): string {
  if (missing.titles && missing.sources) {
    return "Add a job title and a source to search.";
  }
  if (missing.titles) {
    return "Add a job title to search.";
  }
  return "Add a source to search.";
}

/**
 * Cadence for `pollOutstandingScores` below (ticket 8535a56) -- the
 * second, independent refetch loop this ticket adds alongside the
 * existing `pollSearchStatus` one (APPLICATIONS_REFETCH_EVERY_N_POLLS's
 * own loop, just above). A flat interval, not a backoff schedule like
 * SEARCH_STATUS_POLL_DELAYS_MS below or PreferencesPage's
 * SUGGESTION_RETRY_DELAYS_MS: both of those poll ONE long-running
 * operation (a search run, a single Claude call) whose own typical
 * duration justifies lengthening the gap over time. Scoring is many
 * independent per-(application, resume) jobs running at whatever
 * concurrency the scoring queue allows (apps/api, explicitly out of this
 * ticket's scope) -- there is no single slow operation here to back off
 * against, so a steady cadence is the simpler, equally correct choice.
 * Exported for tests.
 */
export const SCORE_REFETCH_INTERVAL_MS = 5000;

/**
 * How often the calm ApplyBot queue display re-checks GET
 * /applybot/jobs/queue WHILE the queue is non-empty (ticket b3235ef,
 * child #7) -- see `refreshApplyBotQueue`'s own comment for the stop
 * condition (this is never scheduled again once a fetch comes back
 * empty). A flat interval, same reasoning as SCORE_REFETCH_INTERVAL_MS
 * just above: this is many independent per-user jobs draining at
 * whatever rate the worker (a separate process, out of this ticket's
 * scope) gets to them, not one long operation to back off against.
 * Exported for tests.
 */
export const APPLYBOT_QUEUE_POLL_INTERVAL_MS = 5000;

/**
 * Wall-clock bound on how long a single outstanding-scores EPISODE keeps
 * `pollOutstandingScores` retrying before giving up (ticket 8535a56) --
 * see `scorePollDeadlineRef`'s own doc comment for exactly what an
 * "episode" is and why the bound has to be computed once per episode,
 * not once per loop run. This replaces this ticket's FIRST version
 * (REJECTED on adversarial review): that version armed a fresh,
 * function-local `setTimeout` on every entry to `pollOutstandingScores`,
 * which bounded one loop run, not the polling -- under realistic
 * (non-zero) `/applications` latency, the loop's own final refetch could
 * resolve and restart the whole mechanism with a brand new timer before
 * the old one's effects were ever observed, repeating forever. The fix
 * is `scorePollDeadlineRef`: one deadline, computed once, that outlives
 * any number of individual loop runs within the same episode.
 *
 * HONESTY NOTE, since the first version's own comment here claimed more
 * than the code did and that was a review finding in its own right: this
 * value bounds the GAPS between refetch attempts and the episode as a
 * whole. It does NOT, by itself, bound how long any ONE
 * `refetchApplications()` call (ultimately `listApplications()`) may take
 * to answer -- that is now `REQUEST_TIMEOUT_MS`'s job, not this
 * constant's (ticket aea524a; see that constant's own doc comment just
 * below). Before aea524a, `listApplications()` carried no
 * AbortController/timeout of its own at all, so a single hung request
 * left `pollOutstandingScores` suspended on that one `await` for as long
 * as the request took, with `scorePollActiveRef` held true -- i.e. the
 * dashboard silently stopped picking up further scores for the rest of
 * the mount's lifetime, not merely until this deadline. `pollSearchStatus`'s
 * own `getSearchStatus()` call had the identical gap. Both are closed now,
 * but BE PRECISE ABOUT WHAT "closed" BOUGHT, because an earlier revision of
 * this very comment overstated it and the adversarial review caught it. The
 * loop body is sequential: sleep SCORE_REFETCH_INTERVAL_MS, checkpoint,
 * `await refetchApplications()` (now <= REQUEST_TIMEOUT_MS), checkpoint. So
 * checkpoints run at least every SCORE_REFETCH_INTERVAL_MS +
 * REQUEST_TIMEOUT_MS -- 20s, not 5s -- and the worst case is a deadline
 * falling just after the pre-refetch checkpoint, which the post-refetch
 * checkpoint then catches, so the episode ends within REQUEST_TIMEOUT_MS
 * (15s) of this deadline, not within one SCORE_REFETCH_INTERVAL_MS of it.
 * The honest framing: the bound went from UNBOUNDED -- wedged for the rest
 * of the mount -- to deadline + 15s. That is a complete fix of the defect.
 * It is not the tighter bound the sentence here used to assert, and the
 * difference matters, because this is the HONESTY NOTE that exists in the
 * first place because a previous review found this comment claiming more
 * than the code delivered.
 *
 * Ten minutes: comfortably past the 28-second, 64-pair run this ticket's
 * own dogfooding evidence measured (scores written across 00:43:09-
 * 00:43:37, a single search run), long enough that a real, healthy
 * scoring pass is never cut off mid-way, short enough that a pair whose
 * scoring genuinely failed and will never be retried (out of this
 * ticket's scope -- see 50c8135) doesn't poll this dashboard forever.
 * Exported for tests.
 */
export const SCORE_REFETCH_TIMEOUT_MS = 600_000;

/**
 * Per-request budget, now used at FOUR call sites (originally two, ticket
 * aea524a; extended to the other two by bb983f4 -- see both tickets' own
 * history just below). Two of the four are DashboardPage's own unattended
 * poll loops, with nothing waiting on a click to notice if one hangs:
 * `getSearchStatus()` inside `pollSearchStatus`, and `listApplications()`
 * inside `refetchApplications` (shared by both `pollSearchStatus` and
 * `pollOutstandingScores`). Before aea524a, NEITHER call carried any
 * `AbortSignal`/timeout (see
 * `timeoutSignal`'s doc comment in api.ts -- NOT that file's module
 * comment, which is about CORS and API_BASE_URL and says nothing about
 * signals -- and `SCORE_REFETCH_TIMEOUT_MS`'s own "HONESTY NOTE" above
 * for the exact gap), so one hung response left whichever
 * loop was awaiting it suspended on that single `await` for the rest of
 * the mount's lifetime: `finally` never ran, `pollLoopActiveRef`/
 * `scorePollActiveRef` never cleared, and nothing short of a full reload
 * started a new loop. That is this ticket's own reason for existing --
 * Nicole's dogfooding evidence for the ORIGINAL scoring-refresh bug
 * (8535a56) was exactly this shape: scores silently stopped refreshing
 * because one request never came back.
 *
 * ONE shared constant for both underlying FUNCTIONS (across all four call
 * sites), not a separate budget per function: `getSearchStatus()` and
 * `listApplications()` are both small, same-origin JSON GETs against the
 * same local apps/api instance -- the latter's `?limit=1000` is a bigger
 * payload, but still well under the point where it would need a longer
 * budget at this app's actual scale (see `listApplications`'s own doc
 * comment on that limit in api.ts) -- and nothing about either endpoint's
 * expected latency profile differs enough to justify two numbers that
 * would otherwise have to be kept in sync by hand.
 *
 * 15 seconds: generous against this app's real same-origin, local-
 * Postgres-backed latency (sub-100ms in dev; a genuinely slow real-world
 * response is expected to be low single-digit seconds, nowhere near this),
 * so a healthy-but-slow response is never mistaken for a hang, while
 * short enough that a genuine hang is caught and retried many times
 * within `SCORE_REFETCH_TIMEOUT_MS`'s ten-minute episode budget (dozens
 * of attempts, not a handful) and without eating more than one failed
 * attempt's worth of `pollSearchStatus`'s own backoff schedule
 * (`SEARCH_STATUS_POLL_DELAYS_MS`, ~97s end to end).
 *
 * Deliberately NOT a default baked into api.ts itself, and deliberately
 * NOT applied to every fetch in that module -- see `timeoutSignal`'s own
 * doc comment there for the mechanism. Originally (ticket aea524a) this
 * constant's only two call sites were `pollSearchStatus`'s own
 * `getSearchStatus()` and `refetchApplications`'s `listApplications()`,
 * because those are the only places an UNATTENDED loop awaits the request
 * behind a single-flight ref with nothing else gating the page on it.
 * `loadApplications`'s and `loadSearchStatus`'s mount-time, ONE-SHOT calls
 * to these same two functions deliberately did NOT pass this: neither
 * holds a single-flight ref for a hang to wedge, so a hang there cost a
 * narrower, pre-existing problem instead -- a permanently stuck "Loading
 * your dashboard..." spinner, or a search-status section that stayed
 * silent forever -- which aea524a's own reviewer ruled out of scope on
 * purpose, as its own follow-up ticket.
 *
 * Ticket bb983f4 is that follow-up: it now applies this SAME constant to
 * both mount-time calls too, so a hang there times out exactly like every
 * other call already does, rather than leaving the page with no error and
 * no way forward. `DashboardPage`'s own render turns each resulting
 * `{ ok: false, status: 0 }` into a visible, retryable state -- a
 * full-page error for `loadApplications` (nothing else on the page is
 * useful without it) and a small inline one next to "Run search now" for
 * `loadSearchStatus` (the rest of the dashboard stays useful without it).
 *
 * Still deliberately NOT applied to every other call in api.ts: a
 * user-initiated action (a click, a save, an upload) already has its own
 * visible pending/error state, where an arbitrary timeout risks turning a
 * legitimately slow request into a spurious failure nobody has analyzed.
 * `getSession`'s own mount-time call (`loadSessionDerivedState`) is
 * deliberately excluded too, for a different reason: a failed/slow/hung
 * greeting lookup has its own existing, explicit "never a page-level
 * error, never blocks the page" contract (see that effect's own comment)
 * that bb983f4 leaves untouched -- its scope is specifically applications
 * and search status, not every mount-time fetch on this page. Exported
 * for tests.
 */
export const REQUEST_TIMEOUT_MS = 15_000;

// Every key here is required at the TYPE level (Record<ApplicationStatus, ...>)
// -- adding a 9th status (ApplicationStatus) that apps/api can now return
// without adding its entry here would fail to compile, not silently render
// wrong. That's exactly the guardrail that caught this ticket's own
// "not_interested" addition needing an entry here (StatusFilterPills
// indexes this map unconditionally for every APPLICATION_STATUSES value --
// a missing key would throw at render, not just look wrong).
// Label corrected 2026-12-31 (ticket 6881563): `needs_action`'s human text
// changed from "Needs action" to "Needs your input" -- Nicole's words,
// to match her other tracker and what an ApplyBot pause actually is (it
// stops and waits on HER, which "Needs action" didn't say). The stored
// value, `needs_action`, is unchanged -- only this label string moved.
const STATUS_META: Record<ApplicationStatus, { label: string; variant: BadgeProps["variant"] }> = {
  backlog: { label: "Backlog", variant: "backlog" },
  needs_action: { label: "Needs your input", variant: "needs_action" },
  applied: { label: "Applied", variant: "applied" },
  heard_back: { label: "Heard back", variant: "heard_back" },
  interviewing: { label: "Interviewing", variant: "interviewing" },
  offer: { label: "Offer", variant: "offer" },
  rejected: { label: "Rejected", variant: "rejected" },
  closed: { label: "Closed", variant: "closed" },
  not_interested: { label: "Not interested", variant: "not_interested" },
};

/** Statuses the "Not interested" button is offered for -- mirrors apps/api's DISMISSIBLE_STATUSES (src/db/queries.ts). */
const DISMISSIBLE_STATUSES: readonly ApplicationStatus[] = ["backlog", "needs_action"];

/**
 * Statuses "Apply for me" (ticket ae8519d, epic c02e645's fifth child) is
 * offered for. Deliberately the SAME set as DISMISSIBLE_STATUSES just
 * above, not a separately-maintained list: both buttons only make sense
 * on a row Nicole hasn't acted on yet (backlog/needs_action -- nothing's
 * been sent, so there's still something to either dismiss or, eventually,
 * apply to). An "applied"/"heard_back"/etc. row has already moved past
 * that point either way. Kept as its own named constant rather than
 * inlining `DISMISSIBLE_STATUSES` at the call site so a future ticket that
 * genuinely needs these two buttons' row-eligibility to diverge has an
 * obvious, single place to split them -- see ApplicationRow's
 * `showApplyForMe`, computed separately from (but currently identical to)
 * `isDismissible` for exactly that reason.
 */
const APPLY_FOR_ME_STATUSES: readonly ApplicationStatus[] = DISMISSIBLE_STATUSES;

/**
 * Statuses "Apply manually" (ticket f33049c, epic c02e645's sixth child) is
 * offered for -- again the SAME set as DISMISSIBLE_STATUSES/
 * APPLY_FOR_ME_STATUSES, for the same reason: this button only makes sense
 * on a row nothing has been sent for yet. Unlike "Apply for me", this one is
 * real/functional from day one (opens the posting in a new tab), but "real"
 * doesn't change which rows it's offered on -- an "applied"/"heard_back"/etc.
 * row has already moved past the point where opening the original posting to
 * apply is the relevant action. Kept as its own named constant for the same
 * "an obvious, single place to split them later" reason as
 * APPLY_FOR_ME_STATUSES's own doc comment gives.
 */
const APPLY_MANUALLY_STATUSES: readonly ApplicationStatus[] = DISMISSIBLE_STATUSES;

/**
 * WHY THE "Apply with ApplyBot" BUTTON IS DISABLED ON THIS ROW, as the
 * words the button itself shows -- or null when nothing about ApplyBot
 * blocks it (ticket 3aa8f47).
 *
 * NICOLE'S OWN REPORT, with three of her top jobs queued: "the other 3 are
 * still allowing me to apply with apply bot... those should be disabled
 * whenever any of them are involved in the apply bot." Pressing one
 * answered 409 and looked like nothing happening.
 *
 * DISABLED, NEVER HIDDEN, and the label carries the reason. Both halves are
 * deliberate and both are hers: "disabled" is the word she used, and a
 * button that VANISHES from a row she queued thirty seconds ago reads as
 * the row losing a capability rather than as the state it is in. Ticket
 * bfd1536 is the precedent (she chose a disabled button carrying its own
 * done-ness over a separate pill); ticket c5a5100 is the other half -- a
 * bare greyed control that does not say why is the thing that ticket
 * removed elsewhere.
 *
 * `activeApplyBotJob` (from GET /applications) is the AUTHORITATIVE source:
 * it is scoped to the exact predicate of the one-active-per-application
 * index, so it covers every state an enqueue would be refused for,
 * including the two different `needs_human` cases.
 *
 * `isApplyBotQueuedForThisApplication` (from GET /applybot/jobs/queue,
 * ticket c7b29e1) is kept as a SECOND, FASTER source rather than replaced,
 * and dropping it would be a real regression: a press refreshes the queue
 * endpoint immediately (`onApplyBotEnqueued`) but does NOT refetch the
 * applications list, so between the press and the next list poll the queue
 * read is the only thing that knows this row was just queued. It can only
 * ever report `queued`/`running`, so it contributes the generic
 * already-queued sentence and the authoritative field wins whenever both
 * have an opinion.
 */
function applyBotRowBlockedReason(
  activeJob: ApplicationApplyBotJobResponse | null | undefined,
  isQueuedPerQueueEndpoint: boolean,
): string | null {
  if (activeJob != null) {
    switch (activeJob.status) {
      case "queued":
        return "Already queued";
      case "running":
        return "ApplyBot is working on this";
      default:
        // `needs_human`, which is TWO different real situations told apart
        // by `pastSubmitBoundary` -- see that field's doc comment in
        // packages/shared. Collapsing them into one sentence is the exact
        // bug b3235ef's review caught one layer down, at the enqueue
        // route's error codes: the pre-submit pause really is answerable in
        // "Needs your input", and the post-boundary one provably never
        // appears there, so copy naming that section would be a dead end
        // dressed up as an instruction.
        //
        // The post-boundary wording here says only what is true from this
        // row -- that ApplyBot stopped and cannot queue it again -- and
        // deliberately claims nothing about whether the application was
        // submitted or what the user may do next. That state's own copy and
        // actions are ticket 8d6db9b's subject (Nicole has already written
        // the sentence for it), and this ticket must not pre-empt them; all
        // it owes 8d6db9b is that the row stop offering an action whose
        // only outcome is a 409.
        return activeJob.pastSubmitBoundary
          ? "ApplyBot stopped on this one"
          : "ApplyBot needs your input";
    }
  }
  // Only reachable in the window described above: queued/running per the
  // queue endpoint, with the list response not yet refetched.
  return isQueuedPerQueueEndpoint ? "Already queued" : null;
}

/**
 * THE HEADING OVER A ROW'S ApplyBot REPORT (ticket 843d8d9).
 *
 * A NOUN PHRASE ABOUT THE RUN, not a claim about it, and deliberately so:
 * the sentence underneath is the job's OWN `error` for a failed job, and
 * most of those already begin with the word "ApplyBot", so a heading that
 * re-stated the outcome ("ApplyBot stopped:") would both duplicate the
 * sentence and add a second assertion this ticket has no business making.
 * "Last" is the one thing the heading does assert, and it is true by
 * construction -- the server reports the LATEST job for the application and
 * nothing older (findLastApplyBotOutcomesForApplications).
 *
 * It exists at all because an ApplyBot `error` is NOT always self-
 * identifying: the pre-submit sentences Nicole has seen start with
 * "ApplyBot ...", but `recordApplyJobError` stores whatever was thrown, so
 * a navigation failure or a Playwright timeout reaches this row as an
 * unattributed fragment. Without the heading the row would show a stray
 * technical sentence with no indication of who said it or what it was
 * about.
 */
const APPLYBOT_LAST_RUN_HEADING = "Last ApplyBot run";

/**
 * What the row says for a `succeeded` job that never reached the submit
 * step (ticket 843d8d9).
 *
 * THIS IS THE ONE SENTENCE THIS TICKET WRITES, and it is written because
 * the job wrote none: a `succeeded` row has no `error` (nothing went
 * wrong), so there is nothing to pass through the way the `failed` case
 * does. It is the second half of the same confusion -- a Palantir job read
 * a form, typed nothing, marked itself `succeeded`, and was
 * indistinguishable on this screen from one that really applied.
 *
 * EVERY CLAUSE IS BACKED BY THE DATABASE, NOT BY THE WORKER'S CURRENT
 * SHAPE, which matters because `prep_only` is being retired (step 4 of
 * 389767f) and this state outlives it:
 *
 *  - "finished" -- `status = 'succeeded'`, which the finished_at CHECK ties
 *    to a finish time.
 *  - "without submitting" / "nothing was sent to the employer" --
 *    `submit_attempted_at IS NULL`, a WRITE-ONCE column CHECK-tied to the
 *    phase, so the job provably never crossed the boundary `step.submit`
 *    sits behind.
 *
 * IT DESCRIBES THIS RUN, NEVER THE PRODUCT. That is the copy rule from
 * `3d38caf` -- "Right now ApplyBot never submits" was a build state dressed
 * as a product fact and it outlived the behaviour it described. This
 * sentence reports what one finished job did, in the past tense, and says
 * nothing about what ApplyBot does or will do; it stays true on a row even
 * after the user switches to submit-on-behalf. None of the retired claims
 * pinned by ApplicationPreferencesPage.test.tsx appear in it, and it is not
 * a weaker restatement of any of them.
 */
const APPLYBOT_SUCCEEDED_WITHOUT_SUBMITTING_SENTENCE =
  "ApplyBot finished without submitting this application -- nothing was sent to the employer.";

/**
 * THE SENTENCE A ROW SHOWS FOR ApplyBot's LAST RUN, or null when there is
 * nothing to say (ticket 843d8d9).
 *
 * NULL IS THE NORMAL ANSWER. The server already answers "nothing to report"
 * by sending `lastApplyBotOutcome: null` for every row whose last ApplyBot
 * job is absent, queued, running, paused, stopped at the submit boundary,
 * cancelled, or genuinely submitted -- so this function's own null cases
 * are the narrower ones: no outcome at all, and a `failed` outcome whose
 * `error` did not arrive.
 *
 * THE `failed` ARM RETURNS THE JOB'S OWN TEXT AND NOTHING ELSE -- no
 * prefix, no fallback, no rewrite. `applybot_jobs_error_explains_status`
 * makes a `failed` row without a sentence unreachable through the database,
 * so the null guard here is not a second opinion about that invariant; it
 * is this layer refusing to render an empty notice if the field ever
 * arrives empty anyway. A FALLBACK SENTENCE WOULD BE THE WRONG CHOICE: an
 * invented "something went wrong" is exactly the uninformative shrug this
 * ticket exists to replace, and it would also be indistinguishable on
 * screen from a real report.
 *
 * NOTHING HERE IS AN ACTION, and that is ticket 8d6db9b's line held rather
 * than merely not crossed: this returns a STRING. There is no job id in the
 * outcome, no resolution call, no retry, and no dismissal -- "showing what
 * happened is not the same as offering a retry". The row's existing
 * buttons are untouched by this ticket: a `failed` or `succeeded` job is
 * terminal and outside `applybot_jobs_one_active_per_application`, so
 * "Apply with ApplyBot" was already enabled on these rows before this
 * notice existed and is not enabled BY it.
 */
function applyBotLastRunSentence(
  outcome: ApplicationApplyBotOutcomeResponse | null | undefined,
): string | null {
  if (outcome == null) return null;
  switch (outcome.kind) {
    case "failed":
      return outcome.error;
    case "succeeded-without-submitting":
      return APPLYBOT_SUCCEEDED_WITHOUT_SUBMITTING_SENTENCE;
  }
}

/**
 * Statuses "Tailor resume" is HIDDEN for (ticket 0483591) -- the terminal
 * class, where Nicole is not going to apply: "not_interested" (she ruled
 * it out herself), "rejected" (the employer did), "closed" (the posting
 * did). Tailoring is preparation for applying, so offering it here is an
 * action with no outcome -- the same shape as the first-run defect
 * ticket da7ec2e's review found (the button rendering with no gating at
 * all, so a row with no stored posting could only ever get a 409); that
 * one was fixed by making the error legible, this one by not offering
 * the control in the first place.
 *
 * HIDDEN, not disabled: unlike "Apply for me" (gated on application
 * preferences, a condition expected to resolve true soon after the user
 * configures them -- worth explaining why it's grayed out, since it
 * still *will* work), a terminal status is permanent for this
 * application, same shape as `showApplyManually`'s missing-jobUrl case
 * above -- "hiding it entirely is the more honest rendering" applies
 * here too, and a disabled button nobody can ever unstick is exactly the
 * dead-control-with-no-explanation shape ticket 4c74773 is about, so
 * this sidesteps it rather than writing a caption for it.
 *
 * NOT the full `APPLICATION_STATUSES` minus this set, named explicitly:
 * the PM's own call (ticket 0483591) was deliberately the whole terminal
 * class, not just "not_interested" -- "rejected" and "closed" cost
 * nothing to include today (neither has any rows yet) and head off the
 * same complaint recurring once they do.
 */
const TAILORING_INELIGIBLE_STATUSES: readonly ApplicationStatus[] = [
  "not_interested",
  "rejected",
  "closed",
];

/**
 * Whether `url` is safe to render as a real, clickable `<a href>`: it must
 * parse as an absolute URL whose scheme is exactly `http:` or `https:`.
 *
 * `application.jobUrl` is untrusted data -- it originates from external
 * job-board fetchers (Greenhouse, Lever, Ashby, Rippling, USAJOBS, etc.)
 * and the tracker-import script, and nothing on that ingestion path
 * validates its scheme today. This "Apply manually" button (ticket
 * f33049c) is the first place in this app that turns that field into a
 * clickable link, so it's the first place that needs to guard against a
 * `javascript:...` (or `data:`, `vbscript:`, etc.) value rendering as one.
 * React 18.3 -- this app's version -- only logs a console warning for a
 * `javascript:` href; it does NOT refuse to render it (that protection is
 * React 19+, see https://github.com/facebook/react/pull/26507), so this
 * check can't be skipped on the assumption React already handles it.
 *
 * `new URL` throws on anything that isn't a syntactically valid absolute
 * URL, which doubles as the "is this even a URL at all" check -- the same
 * mechanism apps/api's `optionalHttpUrl` (application-preferences/routes.ts)
 * uses server-side for LinkedIn/GitHub profile URLs, applied here
 * client-side as a simpler rendering guard rather than a backend
 * validator.
 */
function isHttpUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

/**
 * The signed-in dashboard: every application GET /applications reports,
 * each with its current status.
 *
 * Auth/onboarding gate: there is no separate "am I allowed here" check
 * before this. The page's entire gate is still GET /applications alone --
 * apps/api/src/applications/routes.ts runs requireSession THEN
 * requireResume (ticket 95e99a7) on that exact route, so its response code
 * tells this page everything it needs: 401 means "not signed in" (missing,
 * malformed, unknown or expired session -- see
 * apps/api/src/auth/session.ts), 403 means "signed in, but no resume
 * linked yet" (apps/api/src/resumes/routes.ts's requireResume). Both send
 * the visitor back to "/" -- that's deliberate, not an approximation: "/"
 * is where BOTH halves of onboarding (resume upload, Google sign-in) live,
 * so there is nowhere more specific to send either case. Nothing else
 * redirects.
 *
 * GET /auth/session is also fetched now, to read the signed-in user's email
 * for the greeting below, but deliberately in a SEPARATE effect rather
 * than alongside /applications in one Promise.all. Those are not the same
 * thing: Promise.all would keep its gating logic correct (still only
 * /applications' 401 redirects) but would still make /applications'
 * already-successful result wait on /auth/session before anything renders
 * -- a slow or hanging /auth/session would hold the whole page on
 * "Loading..." for no reason. Two independent effects mean /applications
 * drives `state` (loading/redirecting/error/loaded) entirely on its own
 * timing, and /auth/session only ever touches `displayName`, whenever it
 * happens to resolve -- even after the page has already rendered, even if
 * it never resolves at all (same as the nameless greeting).
 *
 * The Gmail connection status/disconnect control (ticket 3f76583) used to
 * live here too, but moved to its own page -- see SettingsPage.tsx, reached
 * via the "Settings" link below -- per ticket 3e9fd91: Nicole didn't want
 * that control so visible on the dashboard.
 */
export default function DashboardPage() {
  const [state, setState] = useState<LoadState>("loading");
  // Ticket bb983f4: bumped only by the full-page error state's "Try
  // again" button (see that render branch below) to re-run ONLY the
  // mount-time `loadApplications` effect just below -- nothing else on
  // this page re-fetches as a side effect of this. A ref, not derived
  // from `state`, so retrying doesn't have to thread through every other
  // piece of state this page tracks.
  const [applicationsRetryToken, setApplicationsRetryToken] = useState(0);
  const [applications, setApplications] = useState<ApplicationResponse[]>([]);
  /**
   * Mirrors `applications`, updated SYNCHRONOUSLY at every one of its own
   * three `setApplications` call sites (loadApplications, refetchApplications,
   * handleMarkedNotInterested), rather than via a separate `useEffect`
   * watching `applications` (ticket 8535a56). `pollOutstandingScores` is a
   * plain async function, not a React effect -- it needs to read the
   * CURRENT application list mid-loop, after its own `await
   * refetchApplications()` resolves, and a React state update's
   * corresponding re-render/effect-flush is not guaranteed to have
   * happened yet at that exact point in the microtask queue. Writing this
   * ref in the same statement as each `setApplications` call removes that
   * race entirely: by the time any `await` that triggered one of those
   * three setters resolves, this ref is already correct, no effect-timing
   * assumption required.
   *
   * "Same statement" means a plain assignment, never inside a
   * `setApplications((previous) => {...})` updater body: an updater is
   * not guaranteed to run exactly once per commit (React may invoke it
   * more than once, e.g. under the `<StrictMode>` this app's own
   * main.tsx wraps everything in), so a side effect written inside one
   * is not actually "synchronous at this call site" -- a first-round
   * review finding against `handleMarkedNotInterested`'s own assignment,
   * fixed by moving it back out to a plain statement there too.
   */
  const applicationsRef = useRef<ApplicationResponse[]>([]);
  const [pagination, setPagination] = useState<ApplicationsPagination | null>(null);
  const [displayName, setDisplayName] = useState<string | null>(null);
  const [statusFilter, setStatusFilter] = useState<StatusFilterValue>("all");
  const [search, setSearch] = useState("");
  // Ticket 12f2508 (epic 9e55f38 child 4 of 5), per Nicole's own follow-up
  // comment on that ticket: the default landing view (statusFilter's own
  // default, "all", above) must be sorted best-match-first, not merely
  // offer that as a toggle a user has to discover -- so "score" is the
  // initial value, not "recent". Deliberately orthogonal to statusFilter
  // (no custom logic coupling the two, per that same comment): whichever
  // status pill is active, this sort order applies to whatever rows pass
  // the filter, same as it would with no filter active at all.
  const [sortOrder, setSortOrder] = useState<SortOrder>("score");

  // Ticket da7ec2e: which application (if any) the tailored-resume review
  // dialog is open for. One dialog for the whole page, not one per row --
  // null means closed. Holding the application object (not just its id)
  // means the dialog never needs this page to look the row back up.
  const [tailoringApplication, setTailoringApplication] = useState<ApplicationResponse | null>(
    null,
  );

  // Ticket b42b56b: which application (if any) the job-description editor is
  // open for. Same shape and same reasoning as `tailoringApplication` above --
  // one dialog for the whole page, null means closed, and holding the object
  // rather than the id means the dialog renders the company and role without
  // looking the row back up.
  const [jobDescriptionApplication, setJobDescriptionApplication] =
    useState<ApplicationResponse | null>(null);

  // Ticket 900a49f: bumped every time the tailoring dialog closes, and
  // handed to every ApplicationRow as a dependency of its own
  // GET-tailored-resume effect. A row has no other signal that a NEW
  // tailored resume may now exist for it -- the dialog that generated one
  // closes into this page, not into that row directly, and the row's own
  // mount-time fetch already ran and resolved before the dialog was ever
  // opened. Bumping on EVERY close (not just a successful generate) is
  // deliberately the simpler, slightly-too-eager choice: an extra refetch
  // after a cancelled/errored dialog costs one more cheap GET, while
  // narrowing this to "only after a real `done` phase" would need the
  // dialog to report its own outcome back up, for a case (closing without
  // generating) that is not the common path this ticket is built for.
  const [tailoredResumeRefreshSignal, setTailoredResumeRefreshSignal] = useState(0);

  // Dashboard nudge signal (ticket 476f4a3, epic c02e645's fourth child):
  // whether the signed-in user has EVER saved application preferences, per
  // GET /application-preferences's `configured` flag (see
  // apps/api/src/application-preferences/routes.ts's toResponse -- true
  // exactly when findApplicationPreferences(userId) !== null, false for an
  // unsaved user's defaults). `null` means "not loaded yet" and, like the
  // other two booleans this nudge's render condition depends on, must
  // never be mistaken for a real "false": it keeps the nudge from
  // flashing on for every user for one render before this resolves.
  const [applicationPreferencesConfigured, setApplicationPreferencesConfigured] = useState<
    boolean | null
  >(null);

  /**
   * This signed-in user's own ApplyBot queue (ticket b3235ef, child #7) --
   * `null` means "not loaded yet," same tri-state discipline as
   * `applicationPreferencesConfigured` above, so the calm queue display
   * below renders nothing rather than flashing "empty" for one frame.
   * `isApplyBotBusy`, derived from this below, is what every OTHER row's
   * button label reads -- see that constant's own comment for the
   * GLOBAL-vs-per-application asymmetry this is deliberately on the
   * global side of. `applicationIds` (ticket c7b29e1) is the
   * per-application half of that same asymmetry: a row checks whether
   * ITS OWN application id is in this set to decide whether it is the
   * one already queued.
   */
  const [applyBotQueue, setApplyBotQueue] = useState<{
    queuedCount: number;
    runningCount: number;
    applicationIds: string[];
  } | null>(null);

  // Whether this user has permanently dismissed ApplicationPreferencesNudge
  // via its "No thanks" button (ticket df4a5db) -- GET
  // /application-preferences/nudge-dismissed's `dismissed` flag. Same
  // null/false/true tri-state as `applicationPreferencesConfigured` just
  // above, and for the same reason: the render condition below already
  // keeps the whole card hidden until `applicationPreferencesConfigured`
  // resolves to a confirmed `false`, so starting THIS flag at `null` too
  // (rather than a plain boolean defaulting `false`) costs a never-
  // dismissed user nothing -- they see no extra render either way, since
  // `applicationPreferencesConfigured` is still gating everything. What it
  // fixes is an ALREADY-dismissed user: a plain `false` default meant this
  // GET resolving after the other two (or failing outright) let the nudge
  // flash on, or stay on, despite the earlier dismissal (opus review,
  // df4a5db). `null` means "don't know yet," so the render condition's
  // `=== false` only shows the card once this has genuinely confirmed
  // "not dismissed" -- never while still in flight or failed.
  const [applicationPreferencesNudgeDismissed, setApplicationPreferencesNudgeDismissed] = useState<
    boolean | null
  >(null);

  // Ticket 8ebc1ad: whether the signed-in user has EVER saved SEARCH
  // preferences, from GET /preferences' `configured` flag (same field
  // ticket f1e686b added to SearchPreferencesResponse -- see
  // apps/api/src/preferences/routes.ts's toResponse, and PreferencesPage's
  // own `configured` state for the other existing consumer). This is a
  // DIFFERENT flag from applicationPreferencesConfigured above -- that one
  // gates the "Apply for me" nudge/button, this one gates "Run search now"
  // and EmptyState's CTA, below.
  //
  // Same null/true/false tri-state discipline as applicationPreferencesConfigured
  // and applicationPreferencesNudgeDismissed above, and for the identical
  // reason: `null` means "GET /preferences hasn't answered yet," and must
  // never be treated as a confirmed "false" -- that would flash "Run search
  // now" hidden and EmptyState's "configure preferences" CTA for an
  // ALREADY-configured user for one render before the real answer arrives.
  // Every render condition that depends on this checks `=== true` or
  // `=== false` explicitly, never a plain truthy/falsy check.
  const [searchPreferencesConfigured, setSearchPreferencesConfigured] = useState<boolean | null>(
    null,
  );

  // Ticket c5a5100: whether the saved preferences row (only meaningful once
  // searchPreferencesConfigured === true) actually has anything in it to
  // search with. `configured` above means "a row exists", nothing more --
  // apps/api/src/preferences/routes.ts sets it as soon as a row is saved,
  // even one with an empty titleInclude or an empty dataSources. But
  // apps/api/src/search/run.ts's own gate is
  // `titlePhrases.length > 0 && dataSources.length > 0`: either empty list
  // means POST /search/run creates a run row, skips the entire pipeline,
  // and closes it with newApplicationCount 0 and no error -- a response
  // that is success-shaped and ambiguous in the UI as currently rendered
  // (newApplicationCount: 0, error: null). However, the skip response
  // returns sources === {} (the skip path initializes sourceResults as an
  // empty object and never writes to it), while any genuine search always
  // has at least one key in sources (each source writes sourceResults[id]
  // unconditionally). So the two ARE distinguishable on record. We prevent
  // the click anyway because the misconfiguration is knowable BEFORE any
  // click, via the titleInclude and dataSources lengths GET /preferences
  // already returns, so we can keep the dead click from ever happening
  // rather than requiring the UI to interpret the response afterward -- see
  // searchWouldBeSkipped's own comment for why PREVENTING was chosen over
  // REPORTING.
  //
  // null until GET /preferences answers, same tri-state discipline as
  // searchPreferencesConfigured just above (and for the same reason: a
  // confirmed `{ titles: false, sources: false }` must never be assumed
  // before the real answer arrives). A failed/errored fetch also leaves
  // this null -- harmless, because every render site below only reads it
  // when searchPreferencesConfigured is confirmed `true`, and a failed
  // fetch sets that to `false` (see the effect below), which already hides
  // "Run search now" entirely.
  const [searchPreferencesMissingLists, setSearchPreferencesMissingLists] = useState<{
    titles: boolean;
    sources: boolean;
  } | null>(null);

  // Ticket 772ab97: a one-time, non-looping highlight on "Run search now"
  // the moment a user lands here right after saving search preferences
  // for the VERY FIRST time -- never on a later visit, even one where
  // they're freshly configured. Starts false; the mount effect below
  // (reading FIRST_SEARCH_PREFS_SAVE_FLAG) is the only thing that ever
  // sets it true, and it's flipped back to false itself once the
  // animation finishes, so it cannot replay even if something else on
  // this page re-renders while it's up.
  const [highlightRunSearchNow, setHighlightRunSearchNow] = useState(false);

  // Ticket faa49d9 (epic 7cb2f02): whether the recruiter-outreach pane is
  // open. Plain boolean, not a tri-state -- unlike the GET-backed flags
  // above, there is no server round trip this needs to wait on: the pane
  // renders entirely from hard-coded fixtures (see
  // RecruiterOutreachPane.tsx), so "open" has no loading phase.
  const [recruiterOutreachOpen, setRecruiterOutreachOpen] = useState(false);

  // "Run search now" (ticket 8d8d3d1, epic c8d2314's final piece).
  // `lastSearchRun` is always the most recent COMPLETED run's summary
  // (never a run that's still going -- see SearchStatusResponse's doc
  // comment), so it alone carries everything the status area needs:
  // trigger type + timestamp, found-count, and per-source failures.
  const [lastSearchRun, setLastSearchRun] = useState<SearchRunSummaryResponse | null>(null);
  // True the instant the button is clicked, before POST /search/run's
  // response arrives -- this is what makes the spinner appear immediately
  // rather than waiting on the network (the ticket's explicit ask).
  const [searchTriggering, setSearchTriggering] = useState(false);
  // True whenever THIS tab knows a run is actually in progress server-side
  // -- either because this tab's own click started one, or because the
  // very first GET /search/status (on mount) already found one running,
  // e.g. triggered from another tab/session. Both cases poll the same way.
  const [searchPolling, setSearchPolling] = useState(false);
  // A failed POST /search/run that ISN'T "already running" (409) -- a 409
  // is not an error from this page's point of view, see handleRunSearchNow.
  const [searchTriggerError, setSearchTriggerError] = useState(false);
  // Set when a poll loop stops WITHOUT ever learning the run actually
  // finished -- a failed GET /search/status mid-poll, or the bounded
  // schedule (SEARCH_STATUS_POLL_DELAYS_MS) running out while the run was
  // still reportedly in progress. In both cases the button silently
  // re-enabling with no message would be misleading (reviewer's note,
  // 8d8d3d1 re-review): the run may well still be going, or may have
  // finished without this tab ever hearing about it. Cleared at the start
  // of every fresh trigger/poll loop.
  const [searchStatusUncertain, setSearchStatusUncertain] = useState(false);

  // Ticket bb983f4: distinct from `searchStatusUncertain` just above, which
  // only ever describes a POLL LOOP that already started losing
  // confidence (it fires from inside `pollSearchStatus`, after a run was
  // already known to exist). This instead covers the mount-time, one-shot
  // `loadSearchStatus` call never getting an answer at all -- including a
  // timeout, now that it carries `REQUEST_TIMEOUT_MS` too (see that
  // constant's own doc comment). Deliberately NOT folded into a page-level
  // error: the dashboard's applications list, search box and status pills
  // are all still fully useful without a search-run status line, so this
  // only ever disables/relabels the small retry control inline next to
  // "Run search now" below, never the whole page.
  //
  // Cleared (review fix, same ticket) by ANY subsequently successful
  // GET /search/status, not only a retry of THIS effect -- see
  // `pollSearchStatus`'s own success branch, the other of the two writes
  // to `false`. Without that second write site, a user who hit this error
  // at mount and then successfully ran (or re-checked) a search via the
  // poll loop kept seeing "Couldn't load your last search status" forever,
  // directly above the status line that proved it false. Masked, not
  // cleared, while `searchStatusUncertain` is also true -- see the render
  // site's own comment for why the fresher signal wins that collision.
  //
  // Second review round: the REVERSE ordering (a click's own successful
  // poll lands and finishes BEFORE the hung mount-time request's own
  // timeout fires) produced the identical stacked-row defect, because
  // clearing on success does nothing to stop a still-pending OLDER
  // attempt from writing `true` afterward. `searchStatusSuccessSequenceRef`
  // (own doc comment above, near `pollLoopActiveRef`) is what closes that
  // direction: the mount effect's own failure write is gated on no
  // success having landed since IT started, not just on this flag's
  // current value.
  const [searchStatusLoadFailed, setSearchStatusLoadFailed] = useState(false);
  // True only while a `loadSearchStatus` attempt (the initial one, or a
  // later retry) is actually in flight -- used solely to disable the
  // retry button and show "Retrying..." so a second click can't start a
  // second, overlapping mount-time check.
  const [searchStatusLoadPending, setSearchStatusLoadPending] = useState(true);
  // Bumped only by the retry button rendered when `searchStatusLoadFailed`
  // is true -- re-runs ONLY the `loadSearchStatus` effect below, the same
  // "retry re-attempts just the thing that failed" scoping as
  // `applicationsRetryToken` above.
  const [searchStatusRetryToken, setSearchStatusRetryToken] = useState(0);

  /**
   * Set when `pollOutstandingScores`'s own episode (see
   * `scorePollDeadlineRef`'s doc comment for what an "episode" is) ends
   * via its deadline while `applications` still shows an outstanding
   * (unscored) pair -- ticket aea524a. Before this ticket, every such stop
   * was entirely silent (see that function's own old doc comment: "nothing
   * on this page is gated on this loop's state... no 'gave up' message to
   * show") -- an honest description of the code at the time, but not an
   * acceptable thing to leave true once a single HUNG request could make
   * that stop happen far sooner than a genuine ten-minute scoring failure,
   * with nothing telling the user their scores might be stale. Same
   * "small, dismissable-by-ignoring text line" posture as
   * `searchStatusUncertain` just above, deliberately -- this is the exact
   * same category of claim ("something didn't confirm; here's what you can
   * do"), just about a different loop.
   *
   * Cleared the moment a fresh episode arms (the applications-watching
   * effect below, `scorePollDeadlineRef`'s own re-arm policy) -- a later,
   * genuinely new outstanding pair gets a clean slate rather than
   * inheriting a stale warning left over from an unrelated, already-ended
   * episode.
   */
  const [scoreRefetchStalled, setScoreRefetchStalled] = useState(false);

  /**
   * Replaces the single `unmountedRef` boolean this ticket originally
   * shipped with (8d8d3d1 re-review, finding #1 -- the actual bug that
   * reproduces in the real dev server, not just in tests). The old code
   * set `unmountedRef.current = true` in a cleanup and never reset it back
   * to `false` -- which is exactly wrong under React's `<StrictMode>`
   * (apps/web/src/main.tsx wraps the whole app in it): StrictMode mounts,
   * unmounts, and remounts a component once in dev as a deliberate "did
   * you clean up correctly" probe. That spurious first unmount flipped the
   * ref permanently, so for the REAL mount's entire lifetime afterward:
   * `loadSearchStatus` below returned early on every call (a returning
   * user's last run never loaded), and `handleRunSearchNow` returned
   * immediately after `await runSearchNow()` without ever calling
   * `setSearchTriggering(false)` (spinner stuck forever, no poll loop, no
   * refetch -- "Run search now" was completely broken in dev, confirmed by
   * rendering this component inside React's own `<StrictMode>` before this
   * fix).
   *
   * `generationRef` fixes this by giving each mount its own generation
   * number instead of one sticky flag:
   *  - Effect SETUP increments the counter and captures the new value as
   *    this mount's own generation.
   *  - Effect CLEANUP bumps the counter again, but only if it is still the
   *    one this cleanup belongs to (`generationRef.current === myGeneration`)
   *    -- true for both a real final unmount and StrictMode's spurious
   *    first unmount.
   *  - Any async continuation (below: `loadSearchStatus`, `pollSearchStatus`,
   *    `handleRunSearchNow`) captures `generationRef.current` the instant it
   *    starts, and compares it back via `isCurrentGeneration` after every
   *    `await`.
   *
   * Under StrictMode: mount #1 sets generation=1; its phantom cleanup bumps
   * it to 2; mount #2 (the one that actually stays) sets generation=3.
   * Work captured under generation=1 compares against 3 forever after --
   * correctly stale, EXACTLY ONCE, not permanently broken. Work captured
   * under generation=3 keeps comparing true until mount #2's *own* cleanup
   * eventually bumps the counter again (real unmount) -- at which point it,
   * too, correctly and PERMANENTLY stops, unlike a counter-only scheme
   * that never resets would wrongly keep allowing it forever past a real
   * unmount if generations were only ever compared by inequality in the
   * other direction. (See `isCurrentGeneration`'s doc comment for why plain
   * equality against the single evolving counter is sufficient for both
   * cases -- no separate "alive" boolean needed.)
   *
   * `pollTimerRef` lives here too (not in `pollSearchStatus` itself, since
   * that's a plain async function, not a `useEffect`): it holds whichever
   * `setTimeout` id `pollSearchStatus` is currently waiting on, so this
   * same cleanup can `clearTimeout` it -- matching PreferencesPage's own
   * `timer`/`clearTimeout(timer)` pattern for `loadSuggestions` (review
   * finding #4). Without this, unmounting mid-poll left a dangling timer
   * that would eventually fire and resume the loop's `await`, relying
   * solely on the generation check below to no-op it rather than never
   * firing at all.
   */
  const generationRef = useRef(0);
  const pollTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  // Single-flight guard (review finding #2): true for as long as ANY poll
  // loop -- started by a click, or by the mount-time status check finding
  // `running: true` -- is actually active. A ref, not state: both call
  // sites must see a synchronously up-to-date answer, not one delayed
  // until React's next render/batch, or a click landing in the same tick
  // as the mount-time check resolving could still slip past it.
  const pollLoopActiveRef = useRef(false);

  /**
   * Ticket bb983f4 (second review round): bumped at EVERY call site that
   * successfully obtains `GET /search/status` and applies it -- both
   * `loadSearchStatus`'s own success branch and `pollSearchStatus`'s --
   * never on a failure. Same "capture a sequence number at the start of
   * an attempt, compare it before writing a result" shape this file
   * already uses for `refetchSequenceRef`/`lastAppliedSequenceRef` (see
   * those refs' own doc comments above) for the identical class of race:
   * two independent fetches of the same resource, started close together,
   * that can resolve in EITHER order.
   *
   * The race this closes: the mount-time `loadSearchStatus` hangs: before
   * its own timeout fires, a click starts `pollSearchStatus`, which
   * succeeds first and renders a real status line. The mount call then
   * times out and reaches its `!result.ok` branch -- but a success has
   * since been obtained and applied, so writing `searchStatusLoadFailed`
   * at that point would render a "couldn't load" error directly beside
   * the real, successful status line it is already contradicting. The
   * reviewer measured this exact stacked pair before this ref existed.
   *
   * `pollLoopActiveRef` alone does NOT close this: by the time the mount
   * call's timeout fires, the poll loop that beat it may have already
   * finished and released that ref (a single completed run, no further
   * polling needed), so `if (!pollLoopActiveRef.current)` in front of the
   * failure write still lets it through -- measured, not assumed. A
   * success that happened and ENDED has to be remembered past the moment
   * it ends, which is exactly what a sequence number (not a boolean "is
   * one active right now") gives you.
   *
   * `loadSearchStatus` captures this ref's value at the instant its own
   * effect starts (before `getSearchStatus()` is even called) and only
   * writes `searchStatusLoadFailed(true)` if the value is UNCHANGED by
   * the time its own response comes back -- i.e. nothing else succeeded
   * in the meantime. No "issued" counterpart is needed here the way
   * `refetchSequenceRef` needs one alongside `lastAppliedSequenceRef`:
   * this ref only ever moves on an actual, applied success, and the
   * mount effect only ever needs to know "did a success land while I was
   * waiting", not "was some other attempt merely issued."
   */
  const searchStatusSuccessSequenceRef = useRef(0);

  /**
   * Single-flight guard for `pollOutstandingScores` (ticket 8535a56) --
   * the SAME pattern as `pollLoopActiveRef` just above, but for a
   * completely independent loop: this one keeps refetching `applications`
   * while any checked (application, resume) pair is still unscored,
   * regardless of whether a search run is in progress. See
   * `hasOutstandingScores`'s own doc comment for why this has to be a
   * second, separate mechanism rather than folded into `pollLoopActiveRef`/
   * `pollSearchStatus` -- scoring outlives the run.
   */
  const scorePollActiveRef = useRef(false);
  // Holds the pending per-tick `setTimeout` id `pollOutstandingScores` is
  // currently waiting on, so the unmount cleanup effect below can clear
  // it -- same reason `pollTimerRef` exists for `pollSearchStatus`.
  const scorePollTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  /**
   * The absolute `Date.now()`-scale deadline for the CURRENT outstanding-
   * scores episode, or `null` when no episode is in progress. Ticket
   * 8535a56, through TWO rejection/fix rounds on adversarial review --
   * see git-bug 8535a56's review comments for the full traces of both.
   * Short version of round 1 (merge attempt #1, REJECTED):
   *
   * The first version armed a fresh `SCORE_REFETCH_TIMEOUT_MS` timer on
   * every single ENTRY to `pollOutstandingScores`, as a function-local
   * variable. That bounds one LOOP RUN, not the polling: when that run's
   * own final `refetchApplications()` call -- the one that happens to be
   * in flight at the exact moment the old per-loop timer fired --
   * resolves, it calls `setApplications(...)`, the loop then sees its own
   * `gaveUp` flag and returns, `finally` releases `scorePollActiveRef`,
   * and only THEN does the `[applications]` watcher effect below observe
   * the new array and start a BRAND NEW loop with a BRAND NEW, fully
   * fresh 600,000ms timer. Under any constant non-zero `/applications`
   * latency where the episode's own 600,000ms lands mid-request often
   * enough, this repeats forever -- proved by the reviewer reproducing it
   * with a 4,000ms-latency mock.
   *
   * Round 1's fix was this ref: a deadline computed ONCE per episode,
   * surviving any number of individual loop runs within it. That part
   * stayed correct through round 2 and is confirmed by mutation --
   * removing the loop-internal `Date.now() >= deadline` checks in
   * `pollOutstandingScores` fails both termination tests. What round 2
   * (REJECTED again) found wrong was the EPISODE BOUNDARY itself -- when
   * this ref gets cleared. The round-1 version cleared it only on
   * `hasOutstandingScores` going false. But a pair that never scores
   * (failed scoring, a queue backlog, a rate-limit -- NOT just "formally
   * unscorable") keeps `hasOutstandingScores` true forever, so the
   * deadline was NEVER cleared once armed by such a pair -- it just sat
   * expired. A LATER, genuinely new unscored pair (a second search run
   * finding a new application, e.g.) then arrived while this ref was
   * still non-null-but-expired, and `maybeStartScorePollLoop` correctly
   * refused to start a loop for an expired deadline -- except that
   * deadline no longer had anything to do with the NEW pair at all. Net
   * effect: Nicole's original bug, recreated -- a score lands, nothing
   * ever fetches it, for the rest of the mount.
   *
   * The fix (this round) is `scorePollEpisodeKeysRef` alongside this ref
   * -- see that ref's own doc comment for the actual mechanism. This ref
   * itself is now set/cleared/re-armed by the `useEffect` below based on
   * SET MEMBERSHIP (are there outstanding keys this ref's episode has
   * never seen before), not merely on the BOOLEAN "is anything
   * outstanding" the round-1 version used.
   */
  const scorePollDeadlineRef = useRef<number | null>(null);
  /**
   * The outstanding (application, resume) pair keys (`outstandingScoreKeys`'s
   * return value) observed at the moment `scorePollDeadlineRef` was last
   * armed or re-armed -- `null` exactly when that ref is `null`. Ticket
   * 8535a56, round 2's fix for the defect described on `scorePollDeadlineRef`'s
   * own doc comment: an episode must be keyed to WHICH pairs are
   * outstanding, not merely to WHETHER any are, or a pair that never
   * resolves permanently blocks every later, genuinely-different pair
   * from ever getting its own episode once the first one's deadline
   * expires.
   *
   * The `useEffect` below applies this policy on every `applications`
   * update:
   *  - no outstanding keys at all -> clear both this ref and the
   *    deadline (the episode is genuinely over).
   *  - no episode in progress (`scorePollDeadlineRef.current === null`)
   *    -> arm a fresh deadline, store the current keys here.
   *  - an episode IS in progress, and every currently-outstanding key is
   *    already in this ref's set -> leave both refs untouched. This is
   *    the case that has to hold for the fix to still bound anything:
   *    `pollOutstandingScores`'s own refetches can only ever report a
   *    SUBSET of the keys that were already outstanding (scoring only
   *    ever REMOVES a pair from the outstanding set by completing it,
   *    never adds one on its own) -- so the loop genuinely cannot re-arm
   *    its own episode, which is the exact property round 1's version
   *    lacked.
   *  - an episode IS in progress, and at least one currently-outstanding
   *    key is NOT in this ref's stored set -> a pair that did not exist
   *    in the stored baseline is now outstanding (new work: another
   *    search run, a scheduled run, another tab). Re-arm: fresh
   *    deadline, replace this ref's stored keys with the full current
   *    set (dead pairs included -- they stay in the baseline and so
   *    never trigger a re-arm by themselves again).
   *
   * A pair that never resolves therefore keeps its OWN key in this set
   * forever and, alone, never causes another re-arm -- its episode still
   * expires on schedule. A pair that is new relative to the stored
   * baseline is what re-arms, and only the SERVER producing a new pair
   * can make that true.
   */
  const scorePollEpisodeKeysRef = useRef<Set<string> | null>(null);

  /**
   * Staleness guard for `refetchApplications` (ticket 0d3604f -- found by
   * da2262c's opus review; broadened after a second opus review on this
   * same ticket found the original scope too narrow). This is a DIFFERENT
   * concern from `generationRef` above, not a reuse of it: `generationRef`
   * answers "is this mount/StrictMode-cycle still current" (one value per
   * component lifetime, bumped on mount/unmount); this answers "has the
   * `applications` list changed, via refetchApplications or via
   * handleMarkedNotInterested's direct local update (see case 2 below),
   * more recently than this particular `refetchApplications` call was
   * issued" -- i.e. would applying this response now overwrite something
   * newer from one of those two paths.
   *
   * `loadApplications`'s initial mount-time load also participates in this
   * same race family, guarded via the separate `lastAppliedSequenceRef`
   * below rather than this one directly -- see that ref's own doc comment
   * for why a second ref, not just a read of this one, was needed (ticket
   * 88b54a3; this used to be a known, explicitly-not-fixed gap noted right
   * here, closed by that ticket).
   *
   * Two distinct races this guards against:
   *
   * 1. refetch-vs-refetch: `refetchApplications` can be, and is, called
   *    from more than one place that can race each other -- the periodic
   *    mid-run refetch (da2262c) and the "Not interested" dismiss flow's
   *    `onStatusConflict` refetch (f1c6cc0) can both be in flight at once,
   *    with no guarantee the one issued FIRST also resolves first. Without
   *    this guard, an older request's response landing after a newer
   *    request's response would overwrite the newer (correct) state with
   *    stale data.
   *
   * 2. refetch-vs-direct-local-update: `handleMarkedNotInterested`'s
   *    success path updates `applications` directly via `setApplications`,
   *    WITHOUT going through `refetchApplications` at all. If a refetch was
   *    already in flight when that direct update happened, the refetch's
   *    sequence number predates the dismissal and its response -- once it
   *    finally resolves -- would otherwise look just as "latest" as it did
   *    when issued, and would overwrite the dismissal with the stale
   *    pre-dismissal data it fetched (reverting the row from "Not
   *    interested" back to its prior status). `handleMarkedNotInterested`
   *    therefore also bumps this same ref on its direct-update path, even
   *    though it never calls `refetchApplications` itself, specifically so
   *    any refetch already in flight at that moment is retroactively marked
   *    stale and gets discarded when it resolves.
   *
   * In both cases the ref is incremented when a change is ISSUED or applied
   * (not when a fetch resolves), so overlapping operations always capture
   * different sequence numbers in the order they occurred, regardless of
   * resolution order. A `refetchApplications` response is only applied to
   * state if its own captured sequence number is still the latest one by
   * the time it comes back -- otherwise it's discarded, even if it happens
   * to be the response that resolved most recently.
   */
  const refetchSequenceRef = useRef(0);

  /**
   * Closes the gap `refetchSequenceRef`'s doc comment above used to
   * describe as a known, explicitly-unfixed hole (ticket 88b54a3):
   * `loadApplications`, the component's very first data load on mount,
   * never read or bumped `refetchSequenceRef` at all, so a same-tick
   * completion refetch (or a direct local update like
   * `handleMarkedNotInterested`'s) that resolved/applied FIRST could still
   * be silently overwritten by the slow initial load's stale snapshot once
   * IT finally resolved, with nothing scheduled to refetch again
   * afterward.
   *
   * A second ref, not just a read of `refetchSequenceRef` itself, is
   * needed because `refetchSequenceRef` is bumped the instant a change is
   * ISSUED (or applied directly), not when a response is actually applied
   * -- a refetch that was issued but then failed, or was itself discarded
   * as stale, still bumps it. If `loadApplications` skipped applying its
   * own response merely because `refetchSequenceRef` had changed at all
   * since it started, a failed/discarded refetch racing it would wrongly
   * suppress the initial load too, potentially leaving the list empty for
   * no good reason. `lastAppliedSequenceRef` instead only ever moves to a
   * sequence number that was ACTUALLY applied to `applications` state --
   * written by `refetchApplications` right after its own
   * `setApplications`/`setPagination` call, and by
   * `handleMarkedNotInterested`'s direct-update path, both alongside their
   * existing `refetchSequenceRef` bump.
   *
   * `loadApplications` captures `refetchSequenceRef.current` as its own
   * "issued at" sequence number the instant its effect runs (synchronously,
   * before its `listApplications()` call or anything else can bump either
   * ref), then -- once its response comes back -- only applies it if
   * `lastAppliedSequenceRef.current` has not moved past that captured
   * number in the meantime. If it has, something newer was already
   * applied while the initial load was in flight, and applying the
   * initial load's now-stale snapshot on top of it would revert that
   * newer state; the data-apply step is skipped, but `setState("loaded")`
   * still runs either way so the page never gets stuck showing "Loading
   * your dashboard...".
   */
  const lastAppliedSequenceRef = useRef(0);

  useEffect(() => {
    generationRef.current += 1;
    const myGeneration = generationRef.current;

    return () => {
      if (generationRef.current === myGeneration) {
        generationRef.current += 1;
      }
      if (pollTimerRef.current !== undefined) {
        clearTimeout(pollTimerRef.current);
        pollTimerRef.current = undefined;
      }
      // Ticket 8535a56: same cleanup, for pollOutstandingScores' own
      // per-tick wait timer. (Its wall-clock bound is `scorePollDeadlineRef`,
      // a plain value with no timer of its own to leak -- see that ref's
      // doc comment.)
      if (scorePollTimerRef.current !== undefined) {
        clearTimeout(scorePollTimerRef.current);
        scorePollTimerRef.current = undefined;
      }
    };
  }, []);

  /**
   * Whether `generation` (captured by some async caller via
   * `generationRef.current` when it started) is still the live one. False
   * for a generation superseded by a later mount (StrictMode's phantom
   * first mount) AND false once that generation's own cleanup has run
   * (this mount's real, final unmount) -- the cleanup above bumps the
   * counter in both cases, so plain equality covers both without a second
   * "alive" flag.
   */
  function isCurrentGeneration(generation: number) {
    return generation === generationRef.current;
  }

  // Ticket bb983f4: `applicationsRetryToken` is the only intentional
  // dependency -- it starts at 0 (so this still runs exactly once on
  // mount, unchanged from before this ticket) and is bumped by nothing
  // except the "Try again" button on the full-page error state below, so
  // a hung/failed load now has a way back that doesn't require a reload.
  // Re-running this effect is deliberately the ENTIRE retry mechanism: no
  // separate "is retrying" plumbing is needed because `setState("loading")`
  // right below puts the page straight back into its own pre-existing
  // loading render, and the effect body below ends in exactly the same
  // three places (redirecting/error/loaded) a first-ever mount would.
  // biome-ignore lint/correctness/useExhaustiveDependencies: applicationsRetryToken is a deliberate re-run trigger, not a value read by this effect -- see comment above.
  useEffect(() => {
    let cancelled = false;
    // Every re-run -- the real first mount, or a later retry -- starts
    // here, so a retry shows the same "Loading your dashboard..." state
    // the first attempt did rather than leaving the error screen up
    // while silently refetching behind it.
    setState("loading");
    // Captured synchronously, the instant this effect runs -- before
    // `listApplications()` or anything else has a chance to bump either
    // sequence ref. See `lastAppliedSequenceRef`'s doc comment above
    // (ticket 88b54a3) for why this, not just "did refetchSequenceRef
    // change at all", is the right comparison below.
    const issuedAtSequence = refetchSequenceRef.current;

    async function loadApplications() {
      // listApplications() itself never rejects (see api.ts) -- it reports
      // every failure, network-level included, through the discriminated
      // result below. This try/catch is a second line of defense in case
      // that contract is ever broken by a future edit, so a surprise
      // rejection still lands on the error state instead of leaving the
      // page stuck on "Loading..." with an unhandled rejection in the
      // console.
      try {
        // `{ timeoutMs: REQUEST_TIMEOUT_MS }` (ticket bb983f4, extending
        // aea524a's mechanism to this mount-time, one-shot call): before
        // this, a hung response left this `await` suspended forever, with
        // nothing to ever set `state` away from "loading" -- the page
        // was stuck on "Loading your dashboard..." with no error and no
        // retry, short of a full reload. A timeout now simply resolves as
        // `{ ok: false, status: 0 }`, which the `!result.ok` branch right
        // below already treats exactly like any other failed load.
        const result = await listApplications({ timeoutMs: REQUEST_TIMEOUT_MS });
        if (cancelled) return;

        if (!result.ok) {
          if (result.status === 401 || result.status === 403) {
            // 401 (not signed in) and 403 (signed in, no resume linked yet --
            // ticket 95e99a7) both land here: both mean "onboarding isn't
            // done", and "/" is where both halves of onboarding happen.
            // Replace, not push -- see router.tsx's module comment on why a
            // redirect the user didn't ask for shouldn't leave "/dashboard"
            // as a Back-able history entry.
            setState("redirecting");
            navigate("/", { replace: true });
            return;
          }
          setState("error");
          return;
        }

        // Skip the apply -- but NOT the "loaded" transition below -- if a
        // newer refetch (or direct local update) has ALREADY been applied
        // since this load was issued (ticket 88b54a3): e.g. a same-tick
        // completion refetch (da2262c) resolving fast with fresher data
        // while this slower initial GET is still in flight. Applying this
        // now-stale snapshot on top of that would silently revert it, with
        // nothing scheduled to refetch again afterward. A refetch that was
        // merely ISSUED but then failed or was itself discarded as stale
        // never moves `lastAppliedSequenceRef`, so it correctly does NOT
        // suppress this apply.
        if (lastAppliedSequenceRef.current <= issuedAtSequence) {
          setApplications(result.data.applications);
          applicationsRef.current = result.data.applications;
          setPagination(result.data.pagination);
        }
        setState("loaded");
      } catch {
        if (!cancelled) setState("error");
      }
    }

    loadApplications();

    return () => {
      cancelled = true;
    };
  }, [applicationsRetryToken]);

  /**
   * Ticket bb983f4: the full-page error state's "Try again" button calls
   * this. It only bumps `applicationsRetryToken` -- the effect above does
   * the rest (sets `state` back to "loading", re-issues the request with
   * the same `REQUEST_TIMEOUT_MS` budget, and lands on "redirecting",
   * "error", or "loaded" exactly as a first mount would). Deliberately
   * does NOT also retry `loadSearchStatus`, `loadSessionDerivedState`, or
   * any of this page's other independent mount-time fetches: only
   * `/applications` failing blanks the whole page, so only it needs a
   * page-level retry. Retrying every mount-time fetch on a single click
   * would double the request load on a struggling backend for sections
   * that never even showed an error.
   */
  function handleRetryApplicationsLoad() {
    setApplicationsRetryToken((token) => token + 1);
  }

  /**
   * Starts (or leaves running) `pollOutstandingScores` the moment the
   * currently-loaded `applications` snapshot itself shows an outstanding
   * (application, resume) pair (ticket 8535a56) -- see
   * `outstandingScoreKeys`/`hasOutstandingScores` and
   * `pollOutstandingScores`'s own doc comments for the full mechanism and
   * why this has to be keyed on `applications` directly rather than on
   * `lastSearchRun`/`searchPolling`: those describe the SEARCH RUN, and
   * this ticket exists precisely because scoring outlives it. Firing on
   * every `applications` change (not just the mount-time load) is what
   * makes a score written AFTER `pollSearchStatus`'s own loop has already
   * stopped -- the exact gap Nicole found -- start this loop fresh off
   * that same update, with no reload needed.
   *
   * `maybeStartScorePollLoop` no-ops if a loop is already active, so this
   * effect re-running on every `applications` update (including the ones
   * `pollOutstandingScores` produces via its own refetches) never spawns a
   * second, CONCURRENT loop -- that guard was verified correct on review
   * and is untouched.
   *
   * THIS is where `scorePollDeadlineRef`/`scorePollEpisodeKeysRef`'s
   * episode boundaries are actually drawn -- see both refs' own doc
   * comments for the full two-round history of why a plain "is anything
   * outstanding" boolean was not enough (round 2's REJECT) on top of why
   * a per-loop-run timer was not enough (round 1's REJECT). The policy,
   * applied on every `applications` update:
   *
   *  1. No outstanding keys at all -> the episode is genuinely over:
   *     clear both refs. A later episode (a future search run's own new
   *     unscored rows, etc.) gets a fully fresh deadline and baseline.
   *  2. No episode in progress (`scorePollDeadlineRef.current === null`)
   *     -> arm one: fresh deadline, store the current keys as the
   *     baseline.
   *  3. An episode IS in progress, and the current keys contain at least
   *     one NOT in the stored baseline -> genuinely new work exists
   *     (another search run, a scheduled run, another tab): re-arm with
   *     a fresh deadline and a baseline replaced by the FULL current set
   *     (so an old, still-dead pair's key is retained too, and therefore
   *     never triggers a re-arm by itself again).
   *  4. Otherwise (an episode is in progress and every current key was
   *     already in the baseline) -> leave both refs untouched. This is
   *     the branch `pollOutstandingScores`'s own refetches land in --
   *     scoring only ever REMOVES keys from the outstanding set by
   *     completing a pair, it never adds one -- which is what keeps the
   *     loop unable to re-arm its own episode.
   *
   * Ticket aea524a: cases 1 and 2/3 (the episode genuinely ending, or a
   * fresh/re-armed episode starting) also clear `scoreRefetchStalled` --
   * whatever stalled a PRIOR episode has no bearing on whether this new
   * one will, and a cleared episode by definition isn't stalled on
   * anything anymore.
   */
  useEffect(() => {
    const keys = outstandingScoreKeys(applications);
    if (keys.size === 0) {
      scorePollDeadlineRef.current = null;
      scorePollEpisodeKeysRef.current = null;
      setScoreRefetchStalled(false);
      return;
    }
    const baseline = scorePollEpisodeKeysRef.current;
    const hasNewKey = baseline === null || [...keys].some((key) => !baseline.has(key));
    if (scorePollDeadlineRef.current === null || hasNewKey) {
      scorePollDeadlineRef.current = Date.now() + SCORE_REFETCH_TIMEOUT_MS;
      scorePollEpisodeKeysRef.current = keys;
      setScoreRefetchStalled(false);
    }
    maybeStartScorePollLoop(generationRef.current);
  }, [applications]);

  useEffect(() => {
    let cancelled = false;

    async function loadSessionDerivedState() {
      // getSession() itself never rejects (see api.ts); guarded the same
      // way as loadApplications() above for the same reason. Any failure
      // here -- a rejection, a non-ok status, a malformed/unexpected body,
      // even a literal `null` -- must only ever mean "no name in the
      // greeting." It must never set `state` to "error": this effect has
      // nothing to do with whether the page loaded, only with how it
      // greets whoever is looking at it.
      try {
        const result = await getSession();
        if (cancelled) return;

        // Optional-chained on `.data` itself, not just `.data.user`: a 200
        // with a literal JSON `null` body is a real response a server can
        // send, and it parses to a JS `null`, not an object -- `data?.user`
        // alone still throws on that. ESLint/TS let the mistake through
        // because the declared type says `data` is always `{ user: ... }`,
        // but that's a compile-time promise about the shape, not a
        // runtime guarantee about what actually came back over HTTP.
        const email = result.ok ? result.data?.user?.email : undefined;
        if (typeof email === "string" && email.length > 0) {
          setDisplayName(deriveDisplayName(email));
        }
      } catch {
        // Swallow: see the comment above this function -- this effect
        // never reports failure as a page-level error.
      }
    }

    loadSessionDerivedState();

    return () => {
      cancelled = true;
    };
  }, []);

  // Independent of, and in parallel with, every other effect here -- same
  // "never blocks page render, never becomes a page-level error" posture
  // as loadSessionDerivedState just above: a failed or slow
  // GET /application-preferences must only ever mean "the nudge doesn't
  // show yet" (applicationPreferencesConfigured stays null), never
  // "Loading your dashboard..." forever and never a page-level error.
  useEffect(() => {
    let cancelled = false;

    async function loadApplicationPreferencesConfigured() {
      try {
        const result = await getApplicationPreferences();
        if (cancelled) return;
        if (result.ok) {
          setApplicationPreferencesConfigured(result.data.configured);
        }
      } catch {
        // Swallow -- see the comment above this function.
      }
    }

    loadApplicationPreferencesConfigured();

    return () => {
      cancelled = true;
    };
  }, []);

  // Pending-timer handle for the self-rescheduling poll below, and a flag
  // the unmount cleanup flips so a response that lands after unmount
  // neither calls setState nor schedules a next tick. A ref, not
  // effect-local `let`s, because `refreshApplyBotQueue` is shared between
  // the mount-time effect below and `handleApplyBotEnqueued` (fired by a
  // button press, not by that effect) -- both have to see and clear the
  // SAME pending timer, or a press right before a scheduled tick would
  // leave two overlapping polls running.
  const applyBotQueuePollTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const applyBotQueueUnmountedRef = useRef(false);

  /**
   * Bumped on every queue read after the first of this mount, and handed
   * to ApplyBotNeedsInputSection as `refreshToken` (ticket c348eaa) -- the
   * whole of this page's half of making a pause reach an already-open
   * dashboard. See that prop's own comment for why this page is what knows
   * when to look.
   *
   * THE FIRST READ IS SKIPPED ON PURPOSE. The section issues its own fetch
   * on mount, concurrently with this one, so a second read of the same
   * endpoint milliseconds later cannot tell anyone anything new -- it
   * would just double a request on every single dashboard load. What it
   * costs is a window no wider than the difference between those two
   * responses' latencies: a job that pauses inside it, on a page whose
   * queue was ALREADY empty, is still missed, exactly as before this
   * ticket. That is a strictly narrower hole than the one being fixed, and
   * it closes on the next press or the next load.
   *
   * A FAILED read bumps nothing (see the `!result.ok` branch below, which
   * returns before this): it tells us nothing changed, so asking the
   * section to look again would be a refetch on no evidence.
   */
  const [applyBotPausedRefreshToken, setApplyBotPausedRefreshToken] = useState(0);
  const applyBotQueueFirstReadRef = useRef(true);

  /**
   * The application ids the PREVIOUS queue read reported as queued/running,
   * or null before the first read has landed -- ticket 3aa8f47's review fix.
   *
   * WHAT IT IS FOR: noticing that a job has LEFT the queue. The row's
   * authoritative ApplyBot state now rides GET /applications
   * (`activeApplyBotJob`), and nothing on this page refetched that list when
   * a job finished, failed or paused -- `refetchApplications` is driven only
   * by the search-status poll loop and the job-description dialog. So a row
   * whose job failed stayed disabled, reading "already queued", until a
   * reload. That is a REGRESSION this ticket introduced: before it, the
   * button's only per-row source was the queue read itself, which drops the
   * id within one poll interval, so the retry path (job fails -> button
   * comes back -> press again) worked. Her own dev data says that path is
   * the common one, not an edge case: failure at `navigating` is her normal
   * outcome.
   *
   * WHY THE ROW CANNOT JUST TRUST THE QUEUE INSTEAD, which is the obvious
   * one-line fix and is wrong. When the queue stops naming an application
   * while the list still says `queued`, the job became one of two things --
   * terminal (enable the button) or `needs_human` (it must STAY disabled,
   * since an enqueue still 409s). The queue endpoint reports
   * `queued`/`running` only and so cannot tell those apart; a row that
   * treated "absent from the queue" as "free" would put the 409 button back
   * on exactly the paused rows this ticket exists to disable.
   *
   * So the queue read does not ANSWER the question, it only notices the
   * question needs asking again: on a departure it refetches the list, and
   * the list's own answer (`null` -> enabled, `{needs_human, ...}` -> still
   * disabled with the right words) is what the row renders. Same shape as
   * `applyBotPausedRefreshToken` above (ticket c348eaa) -- a cheap read
   * telling an authoritative one to look again.
   *
   * ONLY ON A LOSS, never on a gain and never on an unchanged set: a
   * refetch on every tick would be a 1,000-row list re-fetched every 5
   * seconds for as long as anything is queued. A GAIN needs no refetch
   * either -- `isApplyBotQueuedForThisApplication` already disables a
   * freshly-queued row from this same response, which is the whole reason
   * that second source is still read.
   */
  const applyBotQueuedApplicationIdsRef = useRef<readonly string[] | null>(null);

  /**
   * The CURRENT `refetchApplications`, so the queue poll can call it
   * without `refreshApplyBotQueue` taking a dependency on a function that
   * is redeclared every render (which would re-create the callback, and so
   * re-run the mount effect that owns the poll timer, on every render).
   *
   * Safe to call a captured copy: `refetchApplications` closes over nothing
   * reactive -- only refs, `listApplications` and the state setters -- but
   * this keeps that fact from being load-bearing. The initial value is a
   * no-op, which can only ever be reached before the first commit, i.e.
   * before any queue read has happened at all.
   */
  const refetchApplicationsRef = useRef<() => Promise<void>>(async () => {});

  /**
   * How many of this user's ApplyBot jobs are waiting on THEM right now,
   * reported back by ApplyBotNeedsInputSection (ticket 78a59aa). `null`
   * until that section has resolved its own first fetch.
   *
   * WHY THIS NUMBER EXISTS AT ALL. `GET /applybot/jobs/queue` counts
   * `queued` and `running` only, and a paused job is neither -- so the
   * queue display read "ApplyBot queue is empty." while a card for that
   * exact job sat a few pixels away in "Needs your input". Nicole went
   * looking for the queue during her own dogfooding and found a sentence
   * that was, at that moment, false.
   *
   * NOT read from the queue endpoint, and the endpoint is deliberately
   * unchanged: `queuedCount`, `runningCount` and `applicationIds` all mean
   * exactly what they meant before, to every caller (the per-row button
   * labels and `isApplyBotBusy` among them -- "busy" still answers "is the
   * bot moving right now", which a paused job must not make true). The
   * paused count is an ADDITIONAL, third thing the display knows, sourced
   * from the one component that already knows it. See
   * ApplyBotNeedsInputSection's `onPausedCountChange` comment for why
   * deriving it from the rendered list, rather than adding a count to the
   * endpoint, is what makes the line and the cards structurally unable to
   * contradict each other.
   */
  const [applyBotPausedCount, setApplyBotPausedCount] = useState<number | null>(null);

  /**
   * The last NON-NULL paused count this page was told about, or null before
   * the needs-input section has resolved its first fetch -- ticket 3aa8f47's
   * second review fix, and the sibling of the queue-departure one above.
   *
   * THE HOLE IT CLOSES. A job that is `needs_human` is in NEITHER the queued
   * nor the running count, so it never appears in
   * `applicationIds` -- which means `applyBotQueuedApplicationIdsRef` has no
   * membership to lose and literally cannot see that job end. "End this
   * application" (abandonApplyJob, the real control at
   * ApplyBotNeedsInputSection.tsx's `applybot-abandon-*`) therefore removed
   * the card while the row went on reading "ApplyBot needs your input",
   * disabled, asserting a pause that had ended and refusing the retry until
   * a reload. Before this ticket that row was enabled in both states, so
   * abandoning left it correctly pressable: same regression as the queue
   * one, reached by the one path the queue cannot observe.
   *
   * Answering has the milder twin -- resume re-queues the job, so the row
   * keeps saying "needs your input" while it is actually `queued`. Disabled
   * either way, so there only the copy is wrong; this fixes both, since both
   * resolve a card.
   *
   * A DECREASE IS THE SIGNAL. The count comes from the rendered card list
   * (`state.jobs.length`), and the only things that shorten it are the
   * resolutions -- abandon and resume both call `removeJob`. An increase is a
   * NEW pause, which needs no refetch: the row's list value already says
   * `needs_human` from whatever read brought the pause to the page, and the
   * cards' own arrival is what c348eaa's refresh token already handles.
   *
   * LAST NON-NULL, not literally the previous value, and never from
   * `applyBotPausedCount` state: a ref cannot be read stale inside a batch,
   * and holding the last non-null value means a transient null (the section
   * does not currently produce one after its first load -- a failed refetch
   * keeps the cards rather than blanking them -- but nothing here should
   * depend on that) cannot silently become a new baseline and swallow the
   * next real decrease.
   *
   * A FAILED needs-input READ reports 0 rather than null, by that section's
   * documented posture, so a hiccup on its first load costs exactly one
   * extra list read. That is the cheap direction: the alternative is a row
   * that keeps claiming a pause that is over.
   */
  const applyBotLastPausedCountRef = useRef<number | null>(null);

  /**
   * Applies a paused count from ApplyBotNeedsInputSection, and refetches the
   * applications list when that count has GONE DOWN -- see
   * applyBotLastPausedCountRef above for why a decrease is the signal and
   * why this is the only hook that can see an abandon at all.
   *
   * Same three rules as the queue-departure hook: only on a loss, never on a
   * gain, and never on the first report (there is no previous count to have
   * lost anything from, and the list was just fetched).
   */
  function handleApplyBotPausedCountChange(pausedCount: number | null) {
    const previous = applyBotLastPausedCountRef.current;
    if (pausedCount !== null) {
      applyBotLastPausedCountRef.current = pausedCount;
    }
    setApplyBotPausedCount(pausedCount);
    if (previous !== null && pausedCount !== null && pausedCount < previous) {
      void refetchApplicationsRef.current();
      // AND RESTART THE QUEUE POLL (third review fix). A RESUME is the one
      // resolution that puts the job back INTO the queue, and the poll is
      // very likely dead at that moment: a `needs_human` job is counted as
      // neither queued nor running, so the queue the page last read was
      // empty, and `refreshApplyBotQueue` only reschedules itself while
      // non-empty. Nothing else restarts it -- its other two callers are the
      // mount effect and a press on the row's own button. So the resumed job
      // would run, finish or fail, and NO queue read would ever observe that
      // departure: the hook above goes blind and the row sits on "Already
      // queued" until a reload. Her own data says that ending is the common
      // one (3 of 7 jobs failed at `navigating`).
      //
      // THIS CANNOT LOOP, and the bound is tighter than "it terminates": a
      // non-first queue read bumps `applyBotPausedRefreshToken`, the section
      // refetches and reports a count again, and only a LOWER count re-enters
      // this branch. Each pass therefore needs a strictly smaller count than
      // the last, and the count is a non-negative card total -- so at most
      // one pass per card, and in practice exactly one followed by an
      // unchanged count that stops it.
      //
      // It also fixes a PRE-EXISTING defect for free: without a second read
      // the queue line went on saying "ApplyBot queue is empty." after a
      // resume had just put a job in it.
      void refreshApplyBotQueue();
    }
  }

  /**
   * ApplyBot's own queue (ticket b3235ef, child #7): fetches
   * GET /applybot/jobs/queue, applies the result, and reschedules ITSELF
   * on a fixed timer ONLY WHILE NON-EMPTY -- the acceptance criterion's
   * own wording ("drains while non-empty and stops when empty... must not
   * spin, poll hotly, or pick up work nobody asked for"). Any PRIOR
   * pending timer is cleared first, so calling this from a button press
   * (`handleApplyBotEnqueued` below) in between two scheduled ticks can
   * never leave two timers running at once.
   *
   * No generation-tracking machinery like the search-status poll loop
   * elsewhere on this page: that machinery exists because a user-
   * initiated click can start a SECOND, independent poll loop while a
   * mount-time one is still in flight, and the two have to agree on which
   * one owns the state. Here a press calls this SAME function instead of
   * starting a second one, so there is only ever one in-flight fetch and
   * one pending timer to track -- `applyBotQueueUnmountedRef` is all that
   * is needed to stop a late response from acting after unmount.
   */
  const refreshApplyBotQueue = useCallback(async () => {
    if (applyBotQueuePollTimerRef.current !== undefined) {
      clearTimeout(applyBotQueuePollTimerRef.current);
      applyBotQueuePollTimerRef.current = undefined;
    }
    const result = await getApplyBotQueueStatus();
    if (applyBotQueueUnmountedRef.current) return;
    if (!result.ok) {
      // Same "don't guess" posture as applicationPreferencesConfigured's
      // own failure handling above: leave whatever was last known
      // (possibly still null) rather than asserting "empty". No retry is
      // scheduled from a failure -- the queue stays silent until the next
      // deliberate call (an enqueue press), rather than this becoming a
      // second, independent retry loop with its own backoff to get wrong.
      return;
    }
    setApplyBotQueue(result.data);
    // Ticket c348eaa -- see `applyBotPausedRefreshToken` above. Deliberately
    // on EVERY read rather than only on the drain to zero: a press whose job
    // pauses before the next tick, or a job that pauses and is answered
    // between two ticks, both leave the counts looking unchanged, and
    // "unchanged counts" is not evidence that nothing paused.
    if (applyBotQueueFirstReadRef.current) {
      applyBotQueueFirstReadRef.current = false;
    } else {
      setApplyBotPausedRefreshToken((token) => token + 1);
    }
    // Ticket 3aa8f47 review fix: did an application LEAVE the queue since
    // the previous read? If so the list's `activeApplyBotJob` is now stale
    // for that row (the job finished, failed, or paused) and only a refetch
    // can say which -- see applyBotQueuedApplicationIdsRef's doc comment for
    // why the row must not answer that from this response itself.
    //
    // Compared against the PREVIOUS read rather than against the rendered
    // rows: a loss is a transition, and only a transition should cost a
    // request. The ref is written on every read (including the first, which
    // has no predecessor and so can never be a departure) so a page that
    // sits idle with a stable queue never refetches at all.
    const previousQueuedIds = applyBotQueuedApplicationIdsRef.current;
    const stillQueuedIds = new Set(result.data.applicationIds);
    // `=== true`: `undefined` here means "no previous read", which is not a
    // departure -- the same "never mistake not-yet-known for an answer"
    // posture the rest of this page takes with its tri-state values.
    const anyDeparted = previousQueuedIds?.some((id) => !stillQueuedIds.has(id)) === true;
    applyBotQueuedApplicationIdsRef.current = result.data.applicationIds;
    if (anyDeparted) {
      void refetchApplicationsRef.current();
    }
    if (result.data.queuedCount + result.data.runningCount > 0) {
      applyBotQueuePollTimerRef.current = setTimeout(() => {
        void refreshApplyBotQueue();
      }, APPLYBOT_QUEUE_POLL_INTERVAL_MS);
    }
  }, []);

  // Gated on APPLYBOT_UI_ENABLED: with the flag off there is no button and
  // no display to feed, so this never fetches at all (same posture as
  // ApplyBotNeedsInputSection's caller below, and as `getSession`/
  // `listApplications` never querying anything this page doesn't render).
  useEffect(() => {
    if (!APPLYBOT_UI_ENABLED) return;
    applyBotQueueUnmountedRef.current = false;
    // Note: in React StrictMode (dev builds only), this effect runs twice.
    // The first fetch consumes the `applyBotQueueFirstReadRef` skip; the
    // second effect run will bump the token and trigger a second request.
    // This is harmless and dev-only; production builds make one request.
    void refreshApplyBotQueue();
    return () => {
      applyBotQueueUnmountedRef.current = true;
      if (applyBotQueuePollTimerRef.current !== undefined) {
        clearTimeout(applyBotQueuePollTimerRef.current);
        applyBotQueuePollTimerRef.current = undefined;
      }
    };
  }, [refreshApplyBotQueue]);

  /**
   * Passed to every ApplicationRow as `onApplyBotEnqueued` -- fired after
   * ANY outcome of a press (enqueued, already-queued, or the needs_human
   * 409), not just a brand-new job, because all three can change what
   * this user's queue looks like (an "already-queued" press is still
   * informative to re-check after, in case it raced a job finishing).
   * Calls the SAME `refreshApplyBotQueue` the mount effect uses, not a
   * one-off fetch, specifically so a press that finds the queue non-empty
   * resumes/continues the polling loop rather than updating the display
   * once and then going stale until the next mount.
   */
  function handleApplyBotEnqueued() {
    void refreshApplyBotQueue();
  }

  // Ticket 8ebc1ad: independent of, and in parallel with, every other
  // effect here -- same "never blocks page render, never becomes a
  // page-level error" posture as loadApplicationPreferencesConfigured just
  // above: a slow GET /preferences must only ever mean
  // "searchPreferencesConfigured stays null (not loaded yet)," which the
  // render conditions below treat as its own third branch -- NEITHER
  // CTA, "Run search now" hidden -- never "Loading your dashboard..."
  // forever and never a page-level error. (Reworded post-8ebc1ad review:
  // this used to say null was treated the same as a confirmed "false" for
  // EmptyState's CTA, which stopped being true once EmptyState got its
  // genuine null-only branch.)
  //
  // Ticket 772ab97 housekeeping item #2: a REQUEST FAILURE (the `!result.ok`
  // branch, or the catch below) is different from "still loading" -- it's
  // confirmed never going to answer on its own. Left unhandled, that would
  // leave searchPreferencesConfigured null forever, so a zero-application
  // user who hits this gets EmptyState's title-only null branch (no CTA at
  // all) for the rest of the visit -- a mild regression from the
  // always-some-CTA behavior before 8ebc1ad. Deliberate choice: treat a
  // CONFIRMED failure as equivalent to `false` (falls back to the
  // "configure preferences" CTA, same as an honestly-unconfigured user,
  // and keeps "Run search now" hidden, which is correct -- a failed fetch
  // never actually confirmed the user IS configured). The alternative
  // (leave it null forever on failure) was rejected: silently losing all
  // guidance for a zero-application user on a transient network blip is a
  // worse failure mode than briefly misdirecting a configured user to a
  // preferences page they don't need -- and that user still has "Run
  // search now" nowhere else to go on this page anyway while unconfirmed.
  useEffect(() => {
    let cancelled = false;

    async function loadSearchPreferencesConfigured() {
      try {
        const result = await getPreferences();
        if (cancelled) return;
        if (result.ok) {
          setSearchPreferencesConfigured(result.data.configured);
          // Ticket c5a5100: captured alongside `configured`, from the same
          // response, so the two can never disagree about which GET they
          // came from -- see searchPreferencesMissingLists' own comment.
          setSearchPreferencesMissingLists({
            titles: result.data.titleInclude.length === 0,
            sources: result.data.dataSources.length === 0,
          });
        } else {
          setSearchPreferencesConfigured(false);
        }
      } catch {
        if (!cancelled) setSearchPreferencesConfigured(false);
      }
    }

    loadSearchPreferencesConfigured();

    return () => {
      cancelled = true;
    };
  }, []);

  // Ticket 772ab97: read-and-clear, synchronously, on mount -- not tied to
  // the GET /preferences fetch above, and deliberately not gated on
  // searchPreferencesConfigured ever resolving. PreferencesPage's
  // handleSave sets FIRST_SEARCH_PREFS_SAVE_FLAG in sessionStorage right
  // before its post-save navigate() here, ONLY when that save was the
  // user's first-ever one. Removing it in the same breath as reading it
  // means: a later visit never sees it again (nothing sets it without a
  // fresh first-ever save), a page refresh right after landing doesn't
  // replay it, and <StrictMode>'s dev-only double-effect-invocation finds
  // nothing the second time through and leaves highlightRunSearchNow
  // exactly as the first pass set it -- no flicker, no double-set.
  useEffect(() => {
    try {
      if (window.sessionStorage.getItem(FIRST_SEARCH_PREFS_SAVE_FLAG)) {
        window.sessionStorage.removeItem(FIRST_SEARCH_PREFS_SAVE_FLAG);
        setHighlightRunSearchNow(true);
      }
    } catch {
      // sessionStorage can throw in some privacy modes -- missing the
      // highlight is cosmetic, not worth a page-level error over.
    }
  }, []);

  // Independent of, and in parallel with, every other effect here (ticket
  // df4a5db): a failed or slow GET /application-preferences/nudge-dismissed
  // must only ever mean "stays null, so the render condition's `=== false`
  // keeps the nudge from showing until this is confirmed" -- never a
  // page-level error. See applicationPreferencesNudgeDismissed's own
  // comment above for why `null` (not a plain `false` default) is what
  // makes that true.
  useEffect(() => {
    let cancelled = false;

    async function loadApplicationPreferencesNudgeDismissed() {
      try {
        const result = await getApplicationPreferencesNudgeDismissed();
        if (cancelled) return;
        if (result.ok) {
          setApplicationPreferencesNudgeDismissed(result.data.dismissed);
        }
      } catch {
        // Swallow -- see the comment above this function.
      }
    }

    loadApplicationPreferencesNudgeDismissed();

    return () => {
      cancelled = true;
    };
  }, []);

  // Independent of, and in parallel with, GET /applications above -- same
  // "never blocks page render, never becomes a PAGE-LEVEL error" posture
  // as the getSession effect just above (see its own comment): a failed
  // or slow GET /search/status must only ever mean "no status shown yet",
  // never "Loading your dashboard..." forever and never "/dashboard" error.
  //
  // Ticket bb983f4 narrows "never becomes an error" to "never becomes a
  // PAGE-LEVEL error, replacing applications/search/everything else" --
  // it does now surface a small, LOCAL error (`searchStatusLoadFailed`,
  // rendered next to "Run search now" further down) with its own retry,
  // rather than staying silent forever the way this effect did before.
  // Argued choice: this section's data is genuinely optional to the rest
  // of the page (applications, status pills, search are all unaffected
  // by it), so a full-page error here would make a working
  // dashboard look broken over a section that, on its own, is not. See
  // `REQUEST_TIMEOUT_MS`'s own doc comment for why this mount-time call
  // now carries that budget too.
  //
  // If a run is ALREADY in progress by the time this resolves -- most
  // likely another tab/session for this same account triggered it, since
  // this tab hasn't clicked anything yet -- this starts polling right
  // away so the button renders disabled/spinning to match reality, per
  // the ticket's explicit "handle this regardless" note.
  //
  // `searchStatusRetryToken` (ticket bb983f4) is the only intentional
  // dependency added to the array below -- it starts at 0 (so this still
  // runs exactly once on mount, unchanged from before this ticket) and is
  // bumped by nothing except the retry button rendered when
  // `searchStatusLoadFailed` is true, so this re-fetch is entirely
  // user-initiated, never automatic/looping (out of scope per the ticket's
  // own "no retry/backoff policy beyond a user-initiated retry" note).
  //
  // startPollLoop/isCurrentGeneration are intentionally omitted from the
  // dependency array below: stable function bodies (no props/state they
  // close over ever change identity in a way that would change their
  // behavior -- the setters are stable, generationRef/pollLoopActiveRef/
  // pollTimerRef are refs, and refetchApplications reads current state
  // via its own closure the same way handleMarkedNotInterested does).
  // biome-ignore lint/correctness/useExhaustiveDependencies: see comment above.
  useEffect(() => {
    const generation = generationRef.current;
    let cancelled = false;
    setSearchStatusLoadPending(true);
    // Captured synchronously, before `getSearchStatus()` or anything else
    // run by this effect can bump `searchStatusSuccessSequenceRef` -- see
    // that ref's own doc comment for the race this closes (second review
    // round, ticket bb983f4): a success obtained through a DIFFERENT call
    // site (`pollSearchStatus`, started by a click while this request was
    // still in flight) that lands and is applied before this one's own
    // timeout fires.
    const successSequenceAtStart = searchStatusSuccessSequenceRef.current;

    async function loadSearchStatus() {
      // `{ timeoutMs: REQUEST_TIMEOUT_MS }` (ticket bb983f4, extending
      // aea524a's mechanism to this mount-time, one-shot call): a hung
      // response used to leave `lastSearchRun` null and this section
      // permanently blank, with nothing on the page ever explaining why.
      // A timeout now resolves as `{ ok: false, status: 0 }`, which the
      // `!result.ok` branch right below already treats like any other
      // failed status check.
      const result = await getSearchStatus({ timeoutMs: REQUEST_TIMEOUT_MS });
      if (cancelled || !isCurrentGeneration(generation)) return;

      if (!result.ok) {
        // Second review round, ticket bb983f4: only report THIS failure if
        // nothing else has successfully obtained a status in the
        // meantime -- see `searchStatusSuccessSequenceRef`'s own doc
        // comment for the exact race (a click's own `pollSearchStatus`
        // succeeding, and finishing, before this hung mount-time request
        // times out) this guards against. Deliberately does NOT also
        // skip `setSearchStatusLoadPending(false)`: this attempt is over
        // either way, so the retry control (if some LATER failure ever
        // shows it) must not stay stuck reading "Retrying...".
        if (searchStatusSuccessSequenceRef.current === successSequenceAtStart) {
          setSearchStatusLoadFailed(true);
        }
        setSearchStatusLoadPending(false);
        return;
      }
      searchStatusSuccessSequenceRef.current += 1;
      setSearchStatusLoadFailed(false);
      setSearchStatusLoadPending(false);

      // Single-flight guard (review finding #2): if a click already
      // started its own poll loop before this mount-time check resolved,
      // that loop now OWNS `lastSearchRun`/`searchPolling` going forward.
      // This response describes whatever the status was BEFORE that
      // click -- applying it now could clobber a newer value the poll
      // loop already picked up (the exact "slow mount response overwrites
      // a newer lastRun" race the reviewer found), and starting a SECOND
      // loop here would double up every subsequent status check and
      // applications refetch. Bail out entirely rather than doing either.
      if (pollLoopActiveRef.current) return;

      setLastSearchRun(result.data.lastRun);
      if (result.data.running) {
        startPollLoop(generation);
      }
    }

    loadSearchStatus();

    return () => {
      // Generation invalidation (and the pending poll timer, if any) is
      // handled by the mount-tracking effect above. `cancelled` here is
      // just for THIS effect's own re-runs (ticket bb983f4's retry
      // mechanism): it stops a superseded attempt's response from writing
      // `searchStatusLoadFailed`/`searchStatusLoadPending` after a newer
      // retry has already started.
      cancelled = true;
    };
  }, [searchStatusRetryToken]);

  /**
   * Ticket bb983f4: the small retry control rendered next to "Run search
   * now" when `searchStatusLoadFailed` is true. Only bumps
   * `searchStatusRetryToken` -- the effect above does the rest. Guarded
   * against a second click while an attempt (initial or retried) is
   * already in flight, the same way the page itself prevents a second
   * `/applications` retry mid-flight by simply not rendering the button
   * once `state` leaves "error".
   */
  function handleRetrySearchStatusLoad() {
    if (searchStatusLoadPending) return;
    setSearchStatusRetryToken((token) => token + 1);
  }

  /**
   * Starts the poll loop, unless one is already active (review finding
   * #2's single-flight guard) -- the mount-time status check and a click
   * both funnel through this one function rather than calling
   * `pollSearchStatus` (and `setSearchPolling(true)`) directly, so neither
   * call site has to duplicate the guard itself.
   */
  function startPollLoop(generation: number) {
    if (pollLoopActiveRef.current) return;
    pollLoopActiveRef.current = true;
    setSearchStatusUncertain(false);
    setSearchPolling(true);
    void pollSearchStatus(generation);
  }

  /**
   * Polls GET /search/status until the run it finds completes, bounded by
   * SEARCH_STATUS_POLL_DELAYS_MS -- same backoff/stop-condition shape as
   * PreferencesPage's loadSuggestions: an immediate check (no delay before
   * the first request), then a wait before each subsequent check, and a
   * hard stop once the schedule runs out rather than polling forever.
   *
   * Stops (clears `searchPolling`, re-enabling the button, and releases
   * `pollLoopActiveRef` so a later click/mount-check can start a new loop)
   * on: the run completing (`running: false` -- also re-fetches
   * applications, so anything the run just found shows up without a
   * manual reload, per the ticket's requirement 5), a failed status
   * fetch, unmount/a superseded generation, or the bound being reached
   * while still running. The latter two cases deliberately do NOT mean
   * "the run finished" -- `lastSearchRun` is left as whatever it last
   * was, `searchStatusUncertain` is set so the UI says so instead of
   * silently re-enabling the button as if everything resolved normally
   * (review finding #7), and if the run is genuinely still going, a fresh
   * click hits POST /search/run's 409 and this page handles that
   * gracefully too (see handleRunSearchNow) rather than double-starting
   * anything.
   *
   * Also refetches `applications` periodically WHILE still running, not
   * just at completion (ticket da2262c) -- see the `attempt > 0 && attempt
   * % APPLICATIONS_REFETCH_EVERY_N_POLLS === 0` check inline below for the
   * exact cadence and why. This reuses this SAME loop/generation/
   * single-flight machinery rather than adding a second, independent
   * polling mechanism -- deliberately, per that ticket's scoping.
   */
  async function pollSearchStatus(generation: number) {
    try {
      for (let attempt = 0; ; attempt += 1) {
        // `{ timeoutMs: REQUEST_TIMEOUT_MS }` (ticket aea524a): without
        // this, a hung GET /search/status left this `await` suspended for
        // the rest of the mount's lifetime, holding `pollLoopActiveRef`
        // true forever -- see REQUEST_TIMEOUT_MS's own doc comment. A
        // timeout now simply resolves as `{ ok: false, status: 0 }`, which
        // the branch right below already treats exactly like any other
        // failed status check: stop polling and tell the user via
        // `searchStatusUncertain`, rather than silently hanging.
        const result = await getSearchStatus({ timeoutMs: REQUEST_TIMEOUT_MS });
        if (!isCurrentGeneration(generation)) return;

        if (!result.ok) {
          setSearchPolling(false);
          setSearchStatusUncertain(true);
          return;
        }

        // Review fix (ticket bb983f4), two things, in order:
        //
        // 1. Bump the success sequence BEFORE clearing the flag below --
        //    see `searchStatusSuccessSequenceRef`'s own doc comment. This
        //    is what stops the REVERSE ordering: a hung mount-time
        //    `loadSearchStatus` that is still in flight when THIS success
        //    lands must not write `searchStatusLoadFailed(true)` once its
        //    own timeout finally fires, even though it started first.
        //    Narrower claim than an earlier version of this comment made:
        //    this write ALONE only clears an error that's already `true`
        //    when a success reaches here before the mount effect's own
        //    timeout does. It does not, by itself, stop a LATER write of
        //    `true` from a slower, still-pending mount-time attempt --
        //    the sequence bump is the part of this fix that does that.
        // 2. THEN clear the flag -- the ordinary, first-reported
        //    direction (failure, then this success arrives after): a user
        //    who saw "Couldn't load your last search status" at mount,
        //    then clicked "Run search now" and got a real, successful
        //    completion straight back, used to keep seeing that same
        //    error FOREVER, because nothing else in this file ever set it
        //    back to `false`. `loadSearchStatus`'s own success branch is
        //    the only OTHER write site for either the flag or the
        //    sequence ref.
        searchStatusSuccessSequenceRef.current += 1;
        setSearchStatusLoadFailed(false);
        setLastSearchRun(result.data.lastRun);

        if (!result.data.running) {
          // Re-enabling the button (`setSearchPolling(false)`) happens
          // AFTER this refetch resolves, not before (8d8d3d1 second
          // re-review, finding #1): releasing the button early, while this
          // `await` is still in flight, reopens the single-flight guard's
          // own window -- `pollLoopActiveRef.current` isn't cleared until
          // the `finally` below, but the button is the only thing stopping
          // a click from reaching `handleRunSearchNow` in the first place.
          // A click landing in that gap starts a genuine second run
          // server-side (POST /search/run succeeds) while `startPollLoop`
          // silently no-ops against the still-held guard -- no spinner, no
          // status update, nothing on screen, even though a real run is in
          // progress. Keeping the button disabled through this await closes
          // that window: it now covers the exact same span the guard does,
          // so by the time either releases, both have. `setLastSearchRun`
          // above is deliberately NOT part of this reordering -- the
          // "Found X new" status line should (and does) appear immediately
          // once this response arrives, not wait on the refetch too.
          await refetchApplications();
          setSearchPolling(false);
          return;
        }

        // Live-update the application list while the run is STILL going
        // (ticket da2262c), not just at the completion tick handled just
        // above -- this is the only new behavior this ticket adds; the
        // completion refetch above is untouched, pre-existing (8d8d3d1)
        // behavior.
        //
        // `attempt > 0`: skips the loop's very first, immediate check (no
        // delay has elapsed since the run was confirmed started, whether
        // by this tab's own click or another tab's, per startPollLoop's
        // two call sites) -- nothing server-side has had time to change
        // yet, so refetching here would just be a wasted, flicker-risking
        // request. `% APPLICATIONS_REFETCH_EVERY_N_POLLS === 0`: see that
        // constant's own doc comment for why every OTHER tick, not every
        // one.
        //
        // Deliberately reuses `refetchApplications` -- the exact same
        // function the completion branch above and `onStatusConflict`
        // already call -- rather than a second, separately-written
        // fetch-and-setState path: same request, same success/failure
        // handling (silent on failure, matching that function's own doc
        // comment), just invoked on a different schedule.
        //
        // The generation check straight after the `await` (not just relied
        // on via the top-of-loop check before the NEXT `getSearchStatus()`
        // call) matters here specifically: unlike the completion branch
        // above, this one doesn't immediately `return` afterward, so
        // without this check a stale generation (unmounted mid-refetch)
        // would otherwise fall through into scheduling yet another
        // `setTimeout` on a dead poll loop.
        if (attempt > 0 && attempt % APPLICATIONS_REFETCH_EVERY_N_POLLS === 0) {
          await refetchApplications();
          if (!isCurrentGeneration(generation)) return;
        }

        if (attempt >= SEARCH_STATUS_POLL_DELAYS_MS.length) {
          setSearchPolling(false);
          setSearchStatusUncertain(true);
          return;
        }

        await new Promise<void>((resolve) => {
          pollTimerRef.current = setTimeout(() => {
            pollTimerRef.current = undefined;
            resolve();
          }, SEARCH_STATUS_POLL_DELAYS_MS[attempt]);
        });
        if (!isCurrentGeneration(generation)) return;
      }
    } finally {
      pollLoopActiveRef.current = false;
    }
  }

  /**
   * Starts `pollOutstandingScores` unless one is already active (ticket
   * 8535a56) -- same single-flight shape as `startPollLoop` above, so the
   * `applications`-watching effect above never has to duplicate the guard
   * itself, and never doubles up a running loop just because
   * `applications` changed again mid-loop (e.g. from the loop's own
   * refetch). Verified on review: this guard genuinely prevents a second
   * CONCURRENT loop (the ref flip is synchronous, before any `await`),
   * and is load-bearing -- do not remove it.
   *
   * ALSO refuses to start at all once the CURRENT episode's deadline
   * (`scorePollDeadlineRef`, set by the watcher effect above, never by
   * this function) has already passed, even though `scorePollActiveRef`
   * is free to take. NOT LOAD-BEARING for the bound itself (review-2
   * finding against an earlier version of this comment, which
   * overclaimed exactly this): removing this check still leaves every
   * test green, because a loop run started after the deadline just
   * takes one SCORE_REFETCH_INTERVAL_MS sleep and then returns at
   * `pollOutstandingScores`'s own first `Date.now() >= deadline`
   * checkpoint, without ever calling `refetchApplications`. THE ACTUAL
   * BOUND is the episode-scoped `deadline` parameter and the
   * loop-internal checks against it inside `pollOutstandingScores` --
   * this check here is purely an optimization that skips spinning up a
   * loop run (and its one wasted sleep) that would otherwise immediately
   * no-op.
   *
   * Ticket aea524a: that already-expired-deadline early return now also
   * sets `scoreRefetchStalled`. Not load-bearing for the bound here either
   * -- `pollOutstandingScores` itself sets the same flag at its own
   * deadline checkpoints, which is the path that normally gets there
   * first. This one exists for the same defensive-completeness reason as
   * the check it sits in: the `applications`-watching effect can re-run
   * (e.g. a "Not interested" dismiss) after an episode's deadline has
   * already passed without introducing a new key, landing here with
   * `scorePollActiveRef` free and `scoreRefetchStalled` not yet set for
   * THIS particular re-entry -- so the UI stays accurate even along this
   * no-op path.
   */
  function maybeStartScorePollLoop(generation: number) {
    if (scorePollActiveRef.current) return;
    const deadline = scorePollDeadlineRef.current;
    if (deadline === null) return;
    if (Date.now() >= deadline) {
      setScoreRefetchStalled(true);
      return;
    }
    scorePollActiveRef.current = true;
    void pollOutstandingScores(generation, deadline);
  }

  /**
   * Keeps refetching the application list, on SCORE_REFETCH_INTERVAL_MS's
   * flat cadence, for as long as `applications` still has an unscored
   * checked pair (ticket 8535a56) -- see `hasOutstandingScores`'s own doc
   * comment for exactly what that means and why it has to be a condition
   * independent of `pollSearchStatus`'s "is a run in progress" one.
   *
   * Started by `maybeStartScorePollLoop`, called from the
   * `applications`-watching effect above, which fires on EVERY
   * `applications` update regardless of source -- the initial mount-time
   * load, a mid-run periodic refetch, the run-completion refetch, or the
   * "Not interested" dismiss flow's refetch/direct update -- because the
   * one thing that actually matters here is whether the CURRENT snapshot
   * has an unscored pair, not which code path produced it. This is what
   * makes a score written minutes after a search run completed (this
   * ticket's whole reason for existing) show up without a reload:
   * `pollSearchStatus`'s own loop has already stopped by then, but this
   * one starts fresh off the exact same `applications` update that
   * loop's completion-refetch just applied.
   *
   * `deadline` is a PARAMETER, captured once by `maybeStartScorePollLoop`
   * from `scorePollDeadlineRef.current` at the moment THIS loop run
   * starts -- it is not re-read from the ref during the loop, and this
   * function never writes that ref itself. That is deliberate: the
   * episode's deadline is fixed for the episode's whole span, and this
   * one run only ever needs to know what it is, never to extend or
   * re-arm it. (Contrast with the REJECTED first version, which armed a
   * fresh, function-local `SCORE_REFETCH_TIMEOUT_MS` timer on every
   * entry -- see `scorePollDeadlineRef`'s doc comment for why that let
   * the bound reset itself forever under realistic /applications
   * latency.)
   *
   * Every checkpoint below checks `Date.now() >= deadline` directly
   * against that fixed value -- no separate timer object of this loop
   * run's own to leak or to race against the episode boundary. Because
   * the per-tick wait (SCORE_REFETCH_INTERVAL_MS, a plain `setTimeout`
   * with no network dependency) always produces a checkpoint at least
   * that often, the loop can never run more than
   * SCORE_REFETCH_INTERVAL_MS + REQUEST_TIMEOUT_MS past a checkpoint, and
   * can never run more than REQUEST_TIMEOUT_MS past `deadline` itself (the
   * deadline falls just after one checkpoint; the next one catches it) --
   * including the case this comment used to call out as unbounded, before
   * ticket aea524a: if
   * `refetchApplications()` itself is slow, it can now only ever be AS
   * slow as `REQUEST_TIMEOUT_MS` (see that constant's own doc comment),
   * because `listApplications()` is called with that budget and resolves
   * `{ ok: false, status: 0 }` rather than hanging once it's exceeded.
   * `refetchApplications` itself swallows that failure silently (per its
   * own doc comment -- a failed refetch just means "try again next tick",
   * which this loop already does), so a hung backend now costs this loop
   * one `REQUEST_TIMEOUT_MS`-bounded wait per tick instead of the
   * unbounded, forever-suspended `await` it used to.
   *
   * Stops (always via the `finally` below, releasing `scorePollActiveRef`
   * so a LATER loop run -- this same episode, if still before `deadline`,
   * or a future one -- can start) on: no outstanding pairs remaining
   * after a refetch (the success case), an unmounted/superseded
   * generation, or `deadline` having passed. The first is silent (nothing
   * on this page is gated on this loop's state the way the search-run
   * button is on `pollSearchStatus`'s) and needs no message -- the scores
   * are just there. `deadline` having passed now sets `scoreRefetchStalled`
   * (ticket aea524a) right before returning, so the small text line near
   * the sort toggle tells the user their scores might not be current
   * instead of just... stopping. An unmounted/superseded generation sets
   * nothing -- the component (or this stale instance of it) isn't there
   * to show anything to.
   */
  async function pollOutstandingScores(generation: number, deadline: number) {
    try {
      for (;;) {
        await new Promise<void>((resolve) => {
          scorePollTimerRef.current = setTimeout(() => {
            scorePollTimerRef.current = undefined;
            resolve();
          }, SCORE_REFETCH_INTERVAL_MS);
        });
        if (!isCurrentGeneration(generation)) return;
        if (Date.now() >= deadline) {
          setScoreRefetchStalled(true);
          return;
        }

        await refetchApplications();
        if (!isCurrentGeneration(generation)) return;
        if (Date.now() >= deadline) {
          setScoreRefetchStalled(true);
          return;
        }

        if (!hasOutstandingScores(applicationsRef.current)) return;
      }
    } finally {
      scorePollActiveRef.current = false;
    }
  }

  /**
   * "Run search now" (ticket 8d8d3d1). `searchTriggering` is set BEFORE
   * the `await` below, synchronously in the same tick as the click -- so
   * the button disables and shows its spinner immediately, exactly as the
   * ticket asks, without waiting on POST /search/run's response. The
   * request itself still fires right away too (runSearchNow() calls
   * fetch() synchronously); only the *response handling* below is async.
   *
   * A 409 (search_already_running) is NOT treated as a trigger failure:
   * it means a search genuinely is running for this account already (most
   * plausibly from another tab/session, since this page already disables
   * its own button while triggering/polling) -- so this starts polling
   * exactly as if this click's own POST had succeeded, per the ticket's
   * explicit "handle the response correctly regardless" note.
   */
  async function handleRunSearchNow() {
    // Ticket c5a5100: the button is disabled whenever `searchWouldBeSkipped`
    // is true (see its own comment above), so this is belt-and-suspenders
    // against any path that could still reach this handler -- it keeps the
    // handler's own contract ("never starts a run that run.ts's gate would
    // just skip") true independently of the DOM `disabled` attribute.
    if (searchTriggering || searchPolling || searchWouldBeSkipped) return;

    const generation = generationRef.current;
    setSearchTriggering(true);
    setSearchTriggerError(false);

    const result = await runSearchNow();
    if (!isCurrentGeneration(generation)) return;
    setSearchTriggering(false);

    if (result.ok || result.alreadyRunning) {
      startPollLoop(generation);
      return;
    }

    setSearchTriggerError(true);
  }

  /**
   * ApplicationPreferencesNudge's "No thanks" (ticket df4a5db). Hides the
   * nudge immediately, synchronously, before the request to persist that
   * even starts -- the ticket's explicit "hides the nudge immediately"
   * requirement, same immediate-local-update-before-await shape as
   * `handleRunSearchNow` setting `searchTriggering` above. There is no
   * revert-on-failure: a failed POST just means the nudge may come back on
   * a later load (same "never a page-level error" posture as every other
   * fetch on this page), which is far less disruptive than un-hiding a card
   * the user just told this app to stop showing.
   */
  function handleDismissApplicationPreferencesNudge() {
    setApplicationPreferencesNudgeDismissed(true);
    void dismissApplicationPreferencesNudge();
  }

  /**
   * Applies a successful POST /applications/:id/not-interested result to
   * local state, so the row (and the counts/pills derived from
   * `applications` below) reflect it immediately without a full refetch.
   * Keyed by id and otherwise a no-op if that id isn't in the
   * currently-loaded page -- defensive only; ApplicationRow can't call
   * this for an id that didn't come from this same `applications` list.
   *
   * Bumps `refetchSequenceRef` (ticket 0d3604f, second opus review) even
   * though this function never calls `refetchApplications` itself: this is
   * a direct local update to `applications`, and a `refetchApplications`
   * call issued (but not yet resolved) BEFORE this dismissal would
   * otherwise still look "latest" when it eventually resolves, overwriting
   * this dismissal with the stale pre-dismissal data it fetched. Bumping
   * here means any such already-in-flight refetch is retroactively stale
   * by the time it comes back, and gets discarded instead of reverting
   * this change. See `refetchSequenceRef`'s own doc comment above.
   *
   * Also bumps `lastAppliedSequenceRef` to the same new value (ticket
   * 88b54a3): this IS a direct apply to `applications` state, so a slow
   * initial `loadApplications` still in flight at this moment must treat
   * this dismissal the same way it would treat a newer refetch's applied
   * response -- see that ref's own doc comment above.
   */
  function handleMarkedNotInterested(applicationId: string, event: ApplicationStatusEventResponse) {
    refetchSequenceRef.current += 1;
    lastAppliedSequenceRef.current = refetchSequenceRef.current;
    // Computed from the closed-over `applications` value, not via
    // `setApplications`' functional-updater form -- this is an ordinary
    // click handler (not a context where `applications` could be stale
    // relative to some other pending batched update), so there is no
    // reason to need the updater form here at all, and `applicationsRef`
    // needs a PLAIN, single assignment outside of it. `applicationsRef`
    // used to be written INSIDE a `setApplications((previous) => {...})`
    // updater here (review finding, ticket 8535a56's first round): React
    // may invoke an updater function more than once per commit (notably
    // under the `<StrictMode>` this app's own main.tsx wraps everything
    // in) without every one of those invocations actually being the
    // commit that sticks, so a side effect inside one is not the
    // "updated synchronously at this call site" guarantee `applicationsRef`
    // needs -- it could run twice, or its result could be the one
    // StrictMode discards. A plain statement here, outside any updater,
    // runs exactly once, unconditionally.
    const next = applications.map((application) =>
      application.id === applicationId
        ? {
            ...application,
            currentStatus: event.status,
            statusHistory: [...application.statusHistory, event],
          }
        : application,
    );
    applicationsRef.current = next;
    setApplications(next);
  }

  /**
   * Re-fetches the full applications list and replaces local state with
   * whatever the server currently reports. Used when a dismiss attempt
   * 409s (ineligible_status): that means this row's assumed eligibility
   * was already stale by the time the click fired (the application's
   * status changed elsewhere -- another tab, an email-derived update --
   * since this page loaded), so a plain retry of the same request would
   * just 409 again against that same stale snapshot. Refreshing from the
   * server instead means the row (badge, and whether the button is even
   * still offered) reflects reality on the next render, rather than
   * leaving a dead-end "try again" on screen that cannot actually work.
   * Silent on failure here (keeps whatever was already loaded) -- the
   * inline error message ApplicationRow already shows is what tells the
   * user something didn't go as expected either way.
   *
   * Guarded against out-of-order responses (ticket 0d3604f) via
   * `refetchSequenceRef` -- see that ref's own doc comment above for why
   * this is a distinct mechanism from `generationRef`. The sequence number
   * is captured right after it's incremented, i.e. at the moment this
   * request is issued, not after `listApplications()` resolves; the
   * response is only applied to state if no NEWER call to
   * `refetchApplications` has been issued in the meantime.
   *
   * Also bumps `lastAppliedSequenceRef` to this call's own sequence number
   * right alongside the `setApplications`/`setPagination` call below
   * (ticket 88b54a3), but ONLY on that success path -- never on the
   * discard-as-stale return just above, and never when `result.ok` is
   * false. See that ref's own doc comment above for why a response that
   * was issued but never actually applied must not count.
   *
   * `{ timeoutMs: REQUEST_TIMEOUT_MS }` (ticket aea524a) on every call this
   * function makes to `listApplications()`, regardless of which of this
   * function's three callers (the mid-run/completion branches of
   * `pollSearchStatus`, `pollOutstandingScores`, or this dismiss-conflict
   * path) issued it: this is the one function that actually calls
   * `listApplications`, so bounding the request here bounds it for all
   * three at once. Before this, a hung GET /applications left THIS
   * `await` suspended indefinitely, which is what let it wedge whichever
   * poll loop was waiting on it (see REQUEST_TIMEOUT_MS's own doc comment
   * for the full mechanism). A timeout here now simply resolves as
   * `result.ok === false`, which the existing "silent on failure" branch
   * below already handles correctly -- this function's contract (never
   * rejects, silent on any failure) is unchanged, only how fast a failure
   * can now be recognized.
   */
  async function refetchApplications() {
    refetchSequenceRef.current += 1;
    const mySequence = refetchSequenceRef.current;

    const result = await listApplications({ timeoutMs: REQUEST_TIMEOUT_MS });
    if (mySequence !== refetchSequenceRef.current) {
      // A newer refetchApplications() call was issued after this one --
      // this response is stale, out-of-order, and would overwrite fresher
      // state (e.g. un-reverting a dismissal that happened in between).
      // Discard it rather than apply it.
      return;
    }

    if (result.ok) {
      setApplications(result.data.applications);
      applicationsRef.current = result.data.applications;
      setPagination(result.data.pagination);
      lastAppliedSequenceRef.current = mySequence;
    }
  }

  // Ticket 3aa8f47 review fix: keep refetchApplicationsRef pointing at this
  // render's `refetchApplications` so the ApplyBot queue poll can trigger a
  // list refetch on a departure (see that ref's own doc comment). No
  // dependency array on purpose -- this must track EVERY render, and there
  // is nothing to be exhaustive about.
  useEffect(() => {
    refetchApplicationsRef.current = refetchApplications;
  });

  // Which data sources (if any) failed during the last completed search
  // run -- `error !== null` on a SearchRunSourceResultResponse means that
  // source's own fetch failed (distinct from `failedCount`, which counts
  // individual postings that failed to SAVE within an otherwise-successful
  // fetch -- see that type's doc comment in packages/shared). Deliberately
  // `[]`, never shown, when nothing failed: Nicole's explicit ask is to
  // show NOTHING extra for a clean run rather than an empty "0 failures"
  // line (ticket 8d8d3d1) -- this is the compactness she flagged as a
  // thing to watch.
  //
  // Labeled via DATA_SOURCE_LABELS (review finding #5) -- the same map
  // PreferencesPage's checkboxes use -- instead of the raw source id, so
  // this reads "SmartRecruiters" rather than "smartrecruiters". A source
  // id this build's label map doesn't recognize (forward-compat, same
  // posture as STATUS_META's lookup) falls back to the raw id rather than
  // showing nothing.
  const failedSearchSources = useMemo(() => {
    if (!lastSearchRun) return [];
    return Object.entries(lastSearchRun.sources)
      .filter(([, result]) => result.error !== null)
      .map(([sourceId]) => DATA_SOURCE_LABELS[sourceId as DataSourceId] ?? sourceId);
  }, [lastSearchRun]);

  // The compact, single-line summary of the last completed search run
  // (review finding #6): "Manual search · Dec 7, 10:00 AM · Found 3 new"
  // instead of the old two-line "Last search: manual at
  // 12/7/2026, 10:00:00 AM" / "Found 3 new" -- capitalized trigger type,
  // no seconds in the timestamp, one line instead of two. A run-level
  // failure (review finding #3 -- `lastSearchRun.error`, e.g. the run
  // crashed outright rather than any single source failing) replaces the
  // found-count clause with "Search failed" instead, so a failed run never
  // reads as a normal "Found 0 new" -- indistinguishable from a real,
  // successful, empty run.
  const searchStatusLine = useMemo(() => {
    if (!lastSearchRun) return null;
    const triggerLabel =
      lastSearchRun.triggeredBy.charAt(0).toUpperCase() + lastSearchRun.triggeredBy.slice(1);
    const when = new Date(lastSearchRun.startedAt).toLocaleString(undefined, {
      month: "short",
      day: "numeric",
      hour: "numeric",
      minute: "2-digit",
    });
    const outcome = lastSearchRun.error
      ? "Search failed"
      : `Found ${lastSearchRun.newApplicationCount} new`;
    return `${triggerLabel} search · ${when} · ${outcome}`;
  }, [lastSearchRun]);

  // Per-status counts across ALL loaded applications (not the
  // search/filter-narrowed subset below) -- StatusFilterPills' own
  // counters must reflect what's actually loaded regardless of whatever
  // the user currently has filtered or searched for. Only the 9 known
  // statuses (APPLICATION_STATUSES, "not_interested" included as of ticket
  // f1c6cc0) are counted; a null ("no status yet") or unrecognized status
  // (see STATUS_META's lookup comment) simply isn't part of this count.
  const counts = useMemo(() => {
    const base = Object.fromEntries(APPLICATION_STATUSES.map((status) => [status, 0])) as Record<
      ApplicationStatus,
      number
    >;
    for (const application of applications) {
      const status = application.currentStatus;
      if (status !== null && status in base) {
        base[status] += 1;
      }
    }
    return base;
  }, [applications]);

  // The list actually rendered: status-filtered, then search-filtered,
  // then backlog-first sorted (and, within each of those two groups,
  // best-match-first sorted when sortOrder is "score" -- see
  // compareByMatchScore) -- in that order, though filter/search are
  // commutative with each other so the order between those two doesn't
  // matter, only that sorting happens last so it governs final render
  // order.
  const visibleApplications = useMemo(() => {
    const query = search.trim().toLowerCase();
    return applications
      .filter((application) => {
        if (statusFilter !== "all" && application.currentStatus !== statusFilter) {
          return false;
        }
        if (query.length === 0) return true;
        return (
          application.company.toLowerCase().includes(query) ||
          // roleLabel, not `role`, so a row whose title is unknown is found
          // by searching the words the row actually shows (ticket a4a782c).
          // Without it those rows are reachable by company only -- and "which
          // ones am I missing a title for" is exactly the question the 42
          // recovered rows create.
          roleLabel(application.role)
            .toLowerCase()
            .includes(query)
        );
      })
      .sort((a, b) => {
        // Backlog applications represent things waiting on Nicole
        // specifically -- surfaced first, ahead of every other status.
        // Array.prototype.sort has been a STABLE sort since ES2019 (true
        // in Node 22 and every evergreen browser this app targets), so
        // this only ever reorders backlog-vs-non-backlog pairs; it never
        // disturbs relative order within either group.
        const aBacklog = a.currentStatus === "backlog" ? 0 : 1;
        const bBacklog = b.currentStatus === "backlog" ? 0 : 1;
        if (aBacklog !== bBacklog) return aBacklog - bBacklog;
        // Ticket 12f2508: best-match-first WITHIN the backlog/non-backlog
        // group, not instead of it -- Nicole's own reasoning (see that
        // ticket's comment #1) is that match score is a real
        // prioritization signal only for applications not yet acted on
        // (backlog), and merely FYI once past that, so there's no need for
        // special-case logic that scores ONLY within backlog; applying the
        // same comparator to both groups is simpler and does no harm to
        // the FYI group. "recent" skips this and keeps the groups in
        // whatever order they already had (today's pre-ticket behavior).
        if (sortOrder === "score") {
          return compareByBestMatchScore(a.bestMatchScore, b.bestMatchScore);
        }
        return 0;
      });
  }, [applications, statusFilter, search, sortOrder]);

  if (state === "loading" || state === "redirecting") {
    // Deliberately bare: this is either a brief fetch-in-flight state or
    // about to be replaced by the splash page via navigate() above, so it
    // is not worth its own illustrated empty state.
    return (
      <main className="flex min-h-screen items-center justify-center bg-background text-foreground">
        <output className="text-sm text-muted-foreground">Loading your dashboard...</output>
      </main>
    );
  }

  if (state === "error") {
    // This full-page branch is PRE-EXISTING on `main` -- ticket bb983f4
    // only adds the "Try again" button to it, it does not introduce the
    // "blank the whole page on a failed /applications load" behavior
    // itself. That's worth being honest about, because the reason is
    // weaker than a first pass at this comment claimed: the Settings,
    // search-preferences and ApplyBot-preferences links, and "Run search
    // now", all render independently of `applications` and would still
    // work fine on their own -- this screen throws them away too, not
    // just the status pills/search box/rows that genuinely do read from
    // `applications`. Narrowing the blast radius to spare those
    // independent controls would be a real product improvement, but it's
    // a behavior change this ticket never asked for and didn't review --
    // it only reviewed "add a retry to the existing error screen" against
    // the existing full-page branch. Left alone on purpose; a future
    // ticket can make that call deliberately. "Try again" calls
    // `handleRetryApplicationsLoad`, which re-issues ONLY this fetch --
    // see that handler's own comment for why the other mount-time loads
    // are deliberately left alone.
    return (
      <main className="flex min-h-screen flex-col items-center justify-center gap-4 bg-background px-4 text-center text-foreground">
        <p data-testid="dashboard-error" className="text-muted-foreground">
          Something went wrong loading your applications. Mind trying again?
        </p>
        <Button
          type="button"
          data-testid="dashboard-retry-button"
          onClick={handleRetryApplicationsLoad}
        >
          Try again
        </Button>
      </main>
    );
  }

  const greeting = getTimeOfDayGreeting(new Date());

  // Which mechanism produced an empty `visibleApplications` -- the status
  // filter, the search box, or both -- so the empty-state message can
  // name the actual reason instead of always blaming "search" (a status
  // pill with zero matches and no search text typed is not a search
  // result at all).
  const hasActiveStatusFilter = statusFilter !== "all";
  const hasActiveSearch = search.trim().length > 0;
  const emptyResultsMessage =
    hasActiveStatusFilter && hasActiveSearch
      ? "No applications match that status and your search."
      : hasActiveStatusFilter
        ? "No applications match that status."
        : "No applications match your search.";

  /**
   * Ticket 00dbaee: "yikes the dashboard all say scoring" -- Nicole,
   * immediately after a migration cleared every stored score. The
   * dashboard LEFT JOINs scores, so a pair with no row renders
   * "Scoring...", which reads as "work is in progress." It is not: there
   * is no background job -- `sweepMissingScores` is dispatched only from
   * `POST /search/run` (see that function's own doc comment) -- so a pair
   * can sit at "Scoring..." indefinitely with nothing ever going to
   * produce a score for it, and a user who was told exactly this in
   * advance still read it as breakage.
   *
   * This can only ever be TRUE when every one of these holds:
   *  - `searchPreferencesConfigured === true`: the "Run search now" button
   *    this message points at is actually ON THE PAGE. Pointing at a
   *    control that isn't rendered would just move the "infer it"
   *    problem instead of fixing it.
   *  - `!searchTriggering && !searchPolling`: no search run is currently
   *    starting or in progress, by the clearest signal this tab has (its
   *    own click, or GET /search/status finding one already running --
   *    see `searchPolling`'s own doc comment). While either is true, a
   *    sweep is plausibly in flight and "Scoring..." stays the honest
   *    word for it -- unchanged, deliberately: this is a NEW, additive
   *    message, not a replacement for the per-row copy, so the sweep-tail
   *    window after a run completes (the server-side sweep is NOT
   *    awaited by POST /search/run -- see scheduler.ts's own comment) is
   *    at worst a few extra seconds of this banner next to bars that are
   *    about to resolve on their own, not a false "Scoring..." that never
   *    does.
   *  - `hasOutstandingScores`: there is actually something to explain.
   *  - `!hasAnyRealScore`: the WHOLESALE case specifically -- every
   *    application is null, not just a few new ones mid-sweep. A handful
   *    of fresh, genuinely-pending pairs alongside a dashboard full of
   *    real scores is the NORMAL, good-faith "a search just found new
   *    jobs" shape, and does not deserve this message; those stragglers
   *    still fall back to the existing `scoreRefetchStalled` path (ticket
   *    aea524a) if they truly never resolve.
   */
  const noScoreAndNoSweep =
    searchPreferencesConfigured === true &&
    !searchTriggering &&
    !searchPolling &&
    hasOutstandingScores(applications) &&
    !hasAnyRealScore(applications);

  /**
   * Ticket c5a5100. `null` (not yet confirmed either way) and a confirmed
   * `{ titles: false, sources: false }` (genuinely nothing missing) both
   * read as "not skipped" here -- only a CONFIRMED empty list disables the
   * button, same "never treat not-yet-known as a confirmed negative"
   * discipline as searchPreferencesConfigured's own tri-state.
   *
   * PREVENT, not report (the ticket's own two options): both lengths are
   * already sitting in state from the GET this page already makes on
   * mount, before the user ever reaches for the button, so there is
   * nothing to learn by letting the click go through -- POST /search/run
   * would skip the pipeline and return a response indistinguishable from a
   * genuine zero-result run (empty `sources`, `newApplicationCount: 0`, no
   * `error`; see run.ts's gate), which is the exact ambiguity this ticket
   * exists to remove. Disabling the control on a fact already known is
   * simpler than firing a request only to reinterpret its answer, and it
   * can never contradict run.ts's own gate (not touched by this ticket) or
   * the `configured` field's existing meaning (also not touched -- this
   * reads titleInclude/dataSources directly instead of relying on or
   * redefining that flag).
   */
  const searchPreferencesMissing =
    searchPreferencesConfigured === true && searchPreferencesMissingLists !== null
      ? searchPreferencesMissingLists
      : null;
  const searchWouldBeSkipped =
    searchPreferencesMissing !== null &&
    (searchPreferencesMissing.titles || searchPreferencesMissing.sources);

  /**
   * "Busy" (ticket b3235ef, child #7) -- GLOBAL across every row's button
   * on this page, not per-application. This is the deliberate half of the
   * asymmetry the ticket calls out: Nicole's label rule is "if the
   * ApplyBot is busy, they'll ALL say add to ApplyBot queue" -- ANY job
   * this user has running flips every OTHER row's button to "Add to
   * ApplyBot queue" too, even a row whose own application has nothing
   * queued. The uniqueness constraint enforced server-side
   * (applybot_jobs_one_active_per_application) stays strictly
   * per-application -- that is a different question ("can THIS
   * application be queued again") this value has no bearing on.
   *
   * `queued` OR `running`, not just `running`: a user who already has
   * something waiting its turn is "busy" by this definition even before
   * the worker claims it, which is why a second press anywhere reads
   * "add to queue" rather than "apply" (implying an immediate start that
   * isn't accurate once there is already a backlog). `needs_human` jobs
   * are deliberately NOT part of this -- see
   * getApplyBotQueueStatusForUser's own doc comment in apps/api's
   * jobs.ts: a job parked there is not the bot doing anything, it is
   * stalled waiting on the user, so it must not make every other button
   * claim the bot is busy.
   */
  const isApplyBotBusy =
    applyBotQueue !== null && applyBotQueue.queuedCount + applyBotQueue.runningCount > 0;

  return (
    <main className="min-h-screen bg-background px-4 py-16 text-foreground">
      <div className="mx-auto max-w-4xl">
        <motion.div
          initial={{ opacity: 0, y: 12 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.4 }}
          className="mb-10"
        >
          <div className="flex items-start justify-between gap-4">
            <div>
              <p
                className="mb-1 text-sm font-medium text-muted-foreground"
                data-testid="dashboard-greeting"
              >
                {displayName ? `${greeting}, ${displayName}.` : `${greeting}.`}
              </p>
              <h1 className="text-3xl font-bold tracking-tight sm:text-4xl">Your applications</h1>
              {/*
                Ticket 926e975: this used to be a sibling of the header
                ROW below, rendered after both columns -- which meant its
                vertical position was set by whichever column was
                TALLER, not by the heading it actually belongs to. The
                right column stacks up to five things (two links, the
                Run-search button, and up to three status/error/uncertain
                lines), and every one of them
                pushed this further from "Your applications." Nicole,
                live: "its a big gap between that and Your Applications.
                the links on the right are doing it. can it be
                indepedent of those?" -- she diagnosed it correctly.

                Fix: move it here, directly under the `<h1>`, inside the
                LEFT column. Greeting -> heading -> subtitle is now one
                uninterrupted stack, and the right column's height
                (which varies with search state, source failures, and
                the trigger error) cannot touch it any more -- verified
                in a throwaway Chromium harness across all of those
                states; the h1-baseline-to-subtitle distance didn't move.
                (Originally also listed the status funnel's own
                >= 2-statuses visibility rule among the things that
                varied this column's height -- ticket 10e2693 removed
                that component; the measurement and the fix it describes
                are otherwise unaffected.)
              */}
              <p className="mt-2 text-lg text-muted-foreground" data-testid="dashboard-subtitle">
                {pagination && pagination.total > applications.length
                  ? `Showing ${applications.length} of ${pagination.total} -- here's the latest status I've picked up for each.`
                  : "Here's the latest status I've picked up for each one."}
              </p>
            </div>
            {/*
              Top-right -- formerly also where StatusFunnel rendered
              (removed, ticket 10e2693: it was the dashboard's last status
              graphic, and Nicole decided to let it go rather than tune
              its threshold again; StatusFilterPills, below, is now the
              only status signal on this page).

              Ticket cdc84e2: this column itself used to be `shrink-0`,
              and the three links below carried `whitespace-nowrap` --
              correcting a claim repeated around this area (traced to
              ticket 43d44d0's own context, which described the dashboard
              as "viewport-exact ... with zero overflowing elements"
              after that ticket's card-row fix): that was never true of
              THIS column. `shrink-0` plus `whitespace-nowrap` meant
              nothing in it could give, so once a real lastSearchRun (or
              the uncertain/trigger-error message) put a genuinely long,
              single-line, unconstrained string in here, the column's
              max-content width won the layout and the page scrolled
              sideways -- measured (before this fix) 436/375 for a plain
              successful run, 498/375 once the uncertain-status line
              appears, and this reproduced identically on `main`, i.e.
              pre-existing, not introduced by any of today's other work.

              Fix is the inverse of `shrink-0`/`nowrap`: let this column
              actually shrink (`min-w-0`, `shrink-0` removed) and let the
              three links wrap instead of refusing to. The long status/
              uncertain/failed-sources text already had no
              `whitespace-nowrap` on it, so once its container can
              shrink, normal text wrapping takes over -- no separate
              change needed there. The two inner `flex-col` groups below
              also carry `min-w-0`, but that's belt-and-suspenders, not
              load-bearing: they're flex items of a COLUMN container,
              where the cross-axis (width) automatic minimum already
              resolves to fit-content regardless of `min-width: auto` --
              removing either of THOSE two changes nothing pixel-wise
              (confirmed by ablation). Only the outer column's own
              `min-w-0` above is the one actually doing work -- removing
              IT reintroduces the overflow. None of this touches the
              subtitle (still in the LEFT column, per
              926e975 -- its distance from the `<h1>` is `mt-2`, a fixed
              margin with no dependency on this column's width or height,
              and stayed 8.00px in every state measured below).

              Measured in a throwaway Chromium harness (real compiled
              Tailwind + the actual component tree, mocked
              /auth/session, /applications, /preferences, and
              /search/status responses; deleted before commit), against
              BOTH `main` and this branch, identically set up:
                - successful run + status line: 436/375 (main) ->
                  320/375 (this branch) at 320/360/375/414px.
                - failed sources: 436/375 -> 320/375, same widths.
                - uncertain-status line (driven by failing
                  /search/status mid-poll, same technique the 498px case
                  was originally found with): 498/375 -> 320/375.
                - trigger error, no prior run: 367/320 -> 320/320.
              1280px: scrollWidth/clientWidth 1280/1280 before and after
              (no overflow there either way), and the right column's own
              container rect plus every one of settings-link,
              preferences-link, application-preferences-link,
              run-search-now-button, search-status, and
              search-status-failed-sources came back byte-for-byte
              identical before/after.

              CORRECTION (opus review on this ticket): the true trigger
              for `shrink-0`/`min-w-0`/wrap changing anything is "this
              row's own max-content total exceeds the width available to
              it" -- NOT "the viewport itself overflows". Those are not
              the same threshold, and conflating them is wrong: at
              640/700/768px on `main`, the VIEWPORT never overflows
              (`scrollWidth == clientWidth` there even before this fix),
              but the row's content still doesn't fit at its natural
              size, so on `main` the LEFT column was silently absorbing
              that shrink instead -- row height +16px, the right column
              2.55-25.11px narrower than its max-content, and the status
              line wrapping to two lines, all with zero pixels of
              horizontal overflow to show for it. This fix changes that
              band too (the right column shrinks there now instead of
              the left one silently doing it), it just happens to be
              invisible in the one number (`scrollWidth`) this comment
              was tracking. 1280px is the only width in the matrix above
              where the row's natural size actually fits with room to
              spare, which is the only reason nothing shrinks or wraps
              there either way.
            */}
            <div className="flex min-w-0 flex-col items-end gap-3">
              {/*
                Ticket 3e9fd91: entry point to the Settings page, which
                owns the Gmail connect/disconnect control (ticket 3f76583)
                that used to render directly in this header -- Nicole
                didn't want that control so visible on the dashboard
                itself.
                Ticket e4a0d35 briefly made Settings the sole hub for
                search preferences too, removing this direct link.
                Ticket 97bde9a reverses that part: Nicole decided Settings
                and Preferences should be two separate, equal, top-level
                links from the dashboard, not nested -- a user with
                applications (so past the empty-state CTA) still needs
                /preferences reachable in one click, not two through
                Settings.

                Ticket cdc84e2: `whitespace-nowrap` removed (nothing else
                in this column could shrink past these three otherwise --
                see the column's own comment above) and each link gets
                `flex min-h-11 items-center justify-end text-right ...
                sm:min-h-0`, the same `h-11 sm:h-9` touch-target idiom
                d2449cf already established on the card-row buttons: a
                44px-tall hit target below the `sm` breakpoint (640px)
                only, reverting to the pre-ticket content-driven height
                (~20px, text-sm's line-height) at `sm:` and up, which is
                what keeps 1280px byte-identical. Width was already well
                over 44px on all three even at 320px (shortest,
                "Settings": ~50px unwrapped, but every link's longest
                single WORD -- e.g. "preferences" -- is what actually
                bounds how far it can shrink once wrapping is allowed,
                and that's nowhere near 44px either) so, same as
                d2449cf's own buttons, only height needed bumping.
              */}
              <div className="flex min-w-0 flex-col items-end gap-1">
                <Link
                  to="/settings"
                  data-testid="settings-link"
                  className="flex min-h-11 items-center justify-end text-right text-sm font-medium text-muted-foreground underline-offset-4 hover:text-foreground hover:underline sm:min-h-0"
                >
                  Settings
                </Link>
                <Link
                  to="/preferences"
                  data-testid="preferences-link"
                  className="flex min-h-11 items-center justify-end text-right text-sm font-medium text-muted-foreground underline-offset-4 hover:text-foreground hover:underline sm:min-h-0"
                >
                  Search preferences
                </Link>
                {APPLYBOT_UI_ENABLED ? (
                  <Link
                    to="/application-preferences"
                    data-testid="application-preferences-link"
                    className="flex min-h-11 items-center justify-end text-right text-sm font-medium text-muted-foreground underline-offset-4 hover:text-foreground hover:underline sm:min-h-0"
                  >
                    ApplyBot preferences
                  </Link>
                ) : null}
              </div>
              {/*
                "Run search now" (ticket 8d8d3d1, epic c8d2314's final
                piece), below Settings/Search preferences per Nicole's own
                "below settings and preferences" comment. The rest of the
                dashboard (search box, status pills, Not interested
                buttons, both nav links above) stays fully interactive
                while this is in flight -- nothing here gates `state` or
                wraps the page in an overlay, it only ever touches this
                one button and the small status block below it.

                Ticket 8ebc1ad: the button itself is HIDDEN (not disabled)
                until searchPreferencesConfigured is confirmed `=== true` --
                there's nothing to search for yet otherwise. `null`
                ("not loaded yet") and `false` ("confirmed unconfigured")
                both hide it, same as every other tri-state check on this
                page -- see searchPreferencesConfigured's own comment
                above. The status/error messaging below is untouched by
                this gate: a configured-but-never-run user has no
                lastSearchRun to show anyway, so there's nothing to
                suppress there.

                Ticket 772ab97: two independent, small changes on top of
                the above. (1) `variant="default"` instead of the old
                `variant="outline"` -- Nicole's own read was that the
                outline treatment "blends in"; this is a modest bump to
                the same solid/filled treatment "Save search preferences"
                already uses elsewhere, deliberately not a louder
                attention-grabbing style. (2) `highlightRunSearchNow`
                drives a one-shot pulse + glow (motion.div's `animate`
                keyframes below, plus the ring-* classes) exactly once,
                the first time this mounts after the user's first-ever
                preferences save (see the sessionStorage-flag effect
                above) -- `onAnimationComplete` flips it back off itself,
                so it cannot loop and cannot replay on a later visit. NOT
                a continuous/looping blink on purpose: WCAG flags
                continuously blinking content, and it reads as an error
                state to a lot of people (see ticket 8ebc1ad's own notes).

                Ticket cdc84e2: `min-w-0` added to this wrapper (same
                "let the column actually shrink" fix as the links group
                above) and `h-11 sm:h-9` added to the Button itself --
                the exact touch-target idiom d2449cf already used on the
                card-row buttons, 44px tall below the `sm` breakpoint
                (640px), back to the pre-ticket `size="sm"` height
                (`h-9`, 36px) at `sm:` and up so 1280px is unaffected.
                Width wasn't a concern: "Run search now"/"Searching..."
                with `px-3` was already well over 44px.
              */}
              <div className="flex min-w-0 flex-col items-end gap-1">
                {searchPreferencesConfigured === true && (
                  <motion.div
                    animate={highlightRunSearchNow ? { scale: [1, 1.08, 1] } : { scale: 1 }}
                    transition={{ duration: 0.7, ease: "easeInOut" }}
                    onAnimationComplete={() => setHighlightRunSearchNow(false)}
                  >
                    <Button
                      type="button"
                      variant="default"
                      size="sm"
                      data-testid="run-search-now-button"
                      data-highlighted={highlightRunSearchNow ? "true" : undefined}
                      onClick={handleRunSearchNow}
                      disabled={searchTriggering || searchPolling || searchWouldBeSkipped}
                      className={cn(
                        "h-11 sm:h-9",
                        highlightRunSearchNow &&
                          "ring-2 ring-primary ring-offset-2 ring-offset-background",
                      )}
                    >
                      {(searchTriggering || searchPolling) && (
                        <span
                          aria-hidden="true"
                          data-testid="run-search-now-spinner"
                          className="mr-2 h-3 w-3 animate-spin rounded-full border-2 border-current border-t-transparent"
                        />
                      )}
                      {searchTriggering || searchPolling ? "Searching..." : "Run search now"}
                    </Button>
                  </motion.div>
                )}
                {/*
                  Ticket c5a5100: disabling the button above (rather than
                  hiding it, like the `searchPreferencesConfigured !== true`
                  case does) is only half of "prevent" -- the ticket's own
                  "Note that a disabled button with no explanation is its
                  own silent failure" means this line has to do the other
                  half, and it must point at the specific setting that
                  fixes it (ticket's "Notes" requirement), not just name
                  the problem. `searchPreferencesMissing` is non-null only
                  when `searchWouldBeSkipped` is -- see its own comment
                  above -- so the `!== null` check here is what TypeScript
                  needs to narrow it, not an independent condition.
                */}
                {searchWouldBeSkipped && searchPreferencesMissing !== null && (
                  <p
                    data-testid="search-preferences-empty-reason"
                    className="max-w-[12rem] text-right text-xs text-muted-foreground"
                  >
                    {searchPreferencesMissingReason(searchPreferencesMissing)}{" "}
                    <Link
                      to="/preferences"
                      className="underline underline-offset-4 hover:text-foreground"
                    >
                      Update preferences
                    </Link>
                  </p>
                )}
                {/*
                  Compact by design (Nicole's explicit caveat, ticket
                  8d8d3d1): one line for the run itself (trigger type,
                  timestamp, and outcome -- found-count or "Search failed"),
                  and the failed-sources line only when there's something to
                  say. No search-history page, no per-source breakdown of
                  counts that succeeded -- those are each deliberately out
                  of this ticket's scope.
                */}
                {lastSearchRun && searchStatusLine && (
                  <div
                    data-testid="search-status"
                    className="text-right text-xs text-muted-foreground"
                  >
                    <p data-testid="search-status-last-run">{searchStatusLine}</p>
                    {failedSearchSources.length > 0 && (
                      <p data-testid="search-status-failed-sources">
                        Failed: {failedSearchSources.join(", ")}
                      </p>
                    )}
                  </div>
                )}
                {searchTriggerError && (
                  <p data-testid="search-trigger-error" className="text-xs text-destructive">
                    Couldn't start a search -- try again?
                  </p>
                )}
                {searchStatusUncertain && (
                  <p
                    data-testid="search-status-uncertain"
                    className="text-xs text-muted-foreground"
                  >
                    Couldn't confirm the search finished -- try refreshing in a bit.
                  </p>
                )}
                {/*
                  Ticket bb983f4: the mount-time `loadSearchStatus` call
                  itself never got an answer (including a timeout). Kept as
                  its own flag, separate from `searchStatusUncertain` just
                  above -- that one only ever fires once a poll loop
                  already started and then lost confidence, a different
                  moment with a different (intentionally button-free, per
                  that ticket's own scope) treatment. This one gets an
                  actual retry because nothing else on the page will ever
                  re-attempt it on its own.

                  `&& !searchStatusUncertain` (review fix, same ticket):
                  the two CAN both go true together -- click "Run search
                  now" while this row is already up, and if the backend is
                  still down, `startPollLoop` clears `searchStatusUncertain`
                  first and then `pollSearchStatus`'s own first attempt
                  times out and sets it again, while nothing had cleared
                  THIS flag (it only clears on a genuinely successful
                  status fetch -- see `pollSearchStatus`'s success branch).
                  Without this guard both rows rendered at once, telling
                  the user two different things about one outage. Decided:
                  `searchStatusUncertain` wins -- it is strictly FRESHER
                  information (it can only exist once a real attempt has
                  been made since the last success/click) and it describes
                  the thing the user just did, where this row describes an
                  attempt from before that click. This row still renders
                  alone, unmasked, for as long as no poll loop has ever
                  run.

                  KNOWN GAP, not yet measured: this is the only row in the
                  375px-sensitive header column ticket `cdc84e2` hardened
                  that lays two elements out SIDE BY SIDE horizontally
                  (the message text and the retry button) -- NOT the only
                  `flex items-center` in that column (settings-link,
                  preferences-link and application-preferences-link each
                  carry that same class pair too, three of them added by
                  cdc84e2 itself). It's the horizontal pairing, not the
                  flex display, that makes a row width-sensitive, and
                  that ticket's own viewport tests don't cover this one;
                  nothing here has measured it in real Chromium either
                  (cdc84e2's own doc comment says that measurement, not a
                  jsdom assertion, is the real guard for this column). Not
                  claimed safe; just not yet checked.
                */}
                {searchStatusLoadFailed && !searchStatusUncertain && (
                  <p
                    data-testid="search-status-load-error"
                    className="flex items-center gap-1.5 text-xs text-destructive"
                  >
                    <span>Couldn't load your last search status.</span>
                    <button
                      type="button"
                      data-testid="search-status-retry-button"
                      onClick={handleRetrySearchStatusLoad}
                      disabled={searchStatusLoadPending}
                      className="underline underline-offset-2 disabled:opacity-60"
                    >
                      {searchStatusLoadPending ? "Retrying..." : "Retry"}
                    </button>
                  </p>
                )}
              </div>
            </div>
          </div>
        </motion.div>

        {/*
          THE APPLYBOT QUEUE (ticket b3235ef child #7; given a place of its
          own, and taught about paused jobs, by ticket 78a59aa).

          WHAT CHANGED AND WHY. This was one line of muted grey text at the
          very BOTTOM of the page, below the entire application list.
          Nicole, dogfooding on 2026-12-29: "now I don't see the apply bot
          queue anywhere ... if that feature flag is on, shouldn't I always
          have a good concept of the apply bot queue visually?" She went
          looking for the queue and did not find it, which is the whole
          report -- on a dashboard with any real number of applications the
          line was several screens down, and nothing marked it as the place
          the queue lives.

          THE SHAPE: a bordered strip, immediately under the header and
          directly above "Needs your input", present on EVERY load the flag
          is on for. Three properties do the work:

            - PLACEMENT. Above the application list rather than below it,
              so the queue is visible without scrolling and sits with the
              paused-job cards it describes rather than screens away from
              them. The two now read as one block, which matters because
              they were the two surfaces that CONTRADICTED each other.
            - A BORDER. The bare `<p>` had no boundary of any kind, so
              there was nothing to recognise as "the queue display" even
              once you reached it. The strip matches the Card primitive
              that "Needs your input" below it uses, so the two read as one
              system rather than two unrelated things about the same bot.
            - PERMANENCE. It is here whether or not anything is happening,
              which is exactly what makes it a CONTROL and not an
              ANNOUNCEMENT (faa49d9's constraint; 633c31a's and b26ada9's
              rejection of toasts, banners and pulsing badges). Nothing
              appears, nothing pops, nothing moves. A queue that only
              existed when it was busy would be a notification wearing a
              queue's clothes.

              **SUPERSEDED 2026-12-31 (ticket 774e67a), in exactly the
              shape this bullet warned about.** Nicole: "Whenever ApplyBot
              queue is empty, let's hide the whole red panel and the text.
              It's unnecessary clutter in that sense, especially if people
              aren't using ApplyBot." That is a direct reversal of
              PERMANENCE as stated here -- the panel below now appears
              only once running+queued+waiting is non-zero, i.e. exactly
              when something is happening, which this bullet named as the
              failure mode ("a notification wearing a queue's clothes").
              Nothing here was wrong when written: `faa49d9`, `633c31a`
              and `b26ada9` are three separate tickets that each rejected
              a transient/announcement treatment for a DIFFERENT reason at
              the time, and her 2026-12-31 instruction is a new, explicit
              decision that overrides all three for THIS element, not a
              discovery that any of them were mistaken. Left in place, not
              deleted, per this file's own convention -- see 774e67a's own
              comment on the render condition just below this block for
              the current behaviour and reasoning.

          NICOLE'S EARLIER PLACEMENT, AND WHY MOVING IT IS NOT A REVERSAL
          OF IT. Ticket c7b29e1 recorded: "I want it right aligned, like,
          with the rest of the stuff, like, with the search. You can put it
          under the search results, the apply bot queue, or whatever." The
          firm half of that is the alignment -- "with the search", meaning
          the header's own right column -- and the "or whatever" marks the
          rest as permissive. What shipped put it so far under the search
          results that it was no longer with anything at all. So the text
          KEEPS `text-right`, which is the part she asked for, and moves up
          to where the right-aligned header controls it was meant to match
          actually are. If she wants it back below the list, that is a
          one-line move and the wording is untouched either way.

          EVERY DELIBERATE PROPERTY OF THE OLD LINE SURVIVES. Plain muted
          text, identical in both states, with no count badge, no toast and
          no auto-expanding panel. A job queued an hour ago reads exactly
          the same as one queued a minute ago -- no relative time, no "NEW"
          marker, nothing that ages or decays. An empty queue SAYS SO IN
          WORDS rather than disappearing (633c31a's "distinguish
          nothing-ran from nothing-happened"), and that sentence is
          unchanged to the byte.

          **CORRECTED 2026-12-31 (ticket 774e67a): that last sentence is no
          longer true, and the heading above it ("EVERY DELIBERATE PROPERTY
          OF THE OLD LINE SURVIVES") overclaims now too.** The genuinely-
          empty case no longer says so in words at all -- it renders
          nothing, per Nicole's 2026-12-31 instruction (see the
          PERMANENCE bullet's own 2026-12-31 note above, which names all
          three tickets -- `faa49d9`, `633c31a`, `b26ada9` -- that this
          reverses for this element). Every OTHER property this paragraph
          lists (plain muted text, no count badge, no toast, no
          auto-expanding panel, no relative time, no decay) still holds
          for the non-empty text itself, unchanged; only the empty case's
          wording-vs-disappearing choice flipped.

          THE THIRD ELEMENT is ticket 78a59aa's real fix: "N waiting on
          you". `getApplyBotQueueStatusForUser` counts `queued` and
          `running` only, and a `needs_human` job is NEITHER -- so while a
          job sat waiting for Nicole's answer this line read "ApplyBot
          queue is empty." with the card for that exact job a few pixels
          below it. Measured on `main` before building: with one paused job
          on the wire and the queue reporting 0/0, the card rendered and
          the line still said "empty".

          The count comes from ApplyBotNeedsInputSection, not from the
          queue endpoint, which is unchanged for every other caller -- see
          `applyBotPausedCount`'s own comment above for why that is what
          makes the line and the cards structurally unable to disagree.
          `queuedCount`/`runningCount` are NOT redefined (c348eaa
          deliberately did not redefine them either): "waiting on you" is a
          third, separate number, and `isApplyBotBusy` still means "the bot
          is moving", which a paused job must not make true.

          RENDERS NOTHING UNTIL BOTH NUMBERS ARE KNOWN -- the same "don't
          flash a wrong state" posture as every other tri-state value on
          this page, now covering the paused count too. Showing "empty"
          while the paused list is still in flight would flash the exact
          false sentence this ticket exists to delete.

          TICKET 774e67a: HIDE THE WHOLE STRIP -- border, text, container --
          WHEN THERE IS NOTHING TO SHOW. Nicole, 2026-12-31: "Whenever
          ApplyBot queue is empty, let's hide the whole red panel and the
          text. It's unnecessary clutter ... especially if people aren't
          using ApplyBot." A user who has never touched ApplyBot otherwise
          sees this strip, reading "ApplyBot queue is empty.", on every
          dashboard load.

          "Empty" is ambiguous with three counts on the line, and the
          ambiguity matters: `running + queued` can be zero while a job
          still sits in `applyBotPausedCount` waiting on an answer, and
          that count is deliberately NOT part of the queue proper (b3235ef,
          78a59aa -- see those tickets' own comments above for why). Hiding
          on `running + queued === 0` alone would hide the panel exactly
          while a job is waiting on her input -- removing the one line that
          says something needs her, which contradicts 439cdbb and 483bb56,
          both of which exist to make a waiting job MORE visible, not less.

          So this hides only when ALL THREE are zero -- nothing running,
          nothing queued, nothing waiting. If she ever wants the narrower
          reading instead (hide whenever the bot itself is idle, even with
          something waiting on her), that is this one line:
          `applyBotQueue.queuedCount + applyBotQueue.runningCount === 0`
          in place of the sum below.

          LOADING AND FAILURE ARE UNCHANGED BY THIS TICKET, not re-decided
          by it. `applyBotQueue !== null && applyBotPausedCount !== null`
          (pre-existing, tri-state) already renders nothing until both
          numbers are known -- so this ticket's "hide when there's nothing
          to show" instinct already applied to the loading state before
          this change; a flash of "ApplyBot queue is empty." for one frame
          on every load was never possible. The alternative (render
          immediately, then correct once loaded) was rejected before this
          ticket for exactly that flash, and nothing here revisits it. A
          failed read (`refreshApplyBotQueue`'s `!result.ok` branch above)
          leaves the prior state untouched rather than resetting to null or
          to zero -- so a strip already showing real counts HOLDS them
          through a failed poll rather than disappearing on a hiccup, and a
          page that has never once loaded successfully stays hidden (null)
          rather than guessing empty. Hold, not hide, because a transient
          500 is not evidence the queue drained.
        */}
        {/*
          THE PAGE APPLYBOT IS HOLDING OPEN (ticket f2c6c46, step 2 of epic
          389767f). Above the queue strip on purpose: a held page is the one
          ApplyBot state that is waiting on HER rather than on itself, and
          it expires -- the queue counts below can wait.

          No gate of its own beyond APPLYBOT_UI_ENABLED. The component
          renders nothing at all unless a session is genuinely held, which
          is the same "nothing new renders when there is nothing to say"
          discipline as the section below it; see its own header for why an
          offline worker is deliberately silent here rather than a strip.
        */}
        {APPLYBOT_UI_ENABLED && (
          <ApplyBotHeldSessionView
            applications={applications}
            // A held session IS a `running` job (step 1 kept the row saying
            // so deliberately), so this is an exact gate and not a
            // heuristic: with nothing running, nothing can be held and the
            // component does not poll at all. `null` until the queue read
            // has answered once -- the same tri-state discipline as every
            // other value on this page.
            hasRunningJob={applyBotQueue === null ? null : applyBotQueue.runningCount > 0}
          />
        )}

        {APPLYBOT_UI_ENABLED &&
          applyBotQueue !== null &&
          applyBotPausedCount !== null &&
          applyBotQueue.queuedCount + applyBotQueue.runningCount + applyBotPausedCount > 0 && (
            <div
              data-testid="applybot-queue"
              className="mb-4 rounded-lg border border-border bg-card px-4 py-3"
            >
              <p
                data-testid="applybot-queue-status"
                className="text-right text-sm text-muted-foreground"
              >
                {`ApplyBot: ${applyBotQueue.runningCount} running, ${applyBotQueue.queuedCount} queued, ${applyBotPausedCount} waiting on you.`}
              </p>
            </div>
          )}

        {/*
          "Needs your input" (ticket b1f1a40, ApplyBot child #6): every
          ApplyBot job of this user's currently waiting on them. Unlike the
          nudge just below, this is not conditioned on
          applicationPreferencesConfigured/applications.length -- a paused
          job cannot exist without an application, so there is no "zero
          applications" case to collide with EmptyState over, and the
          component itself renders nothing while loading or when there is
          nothing paused. Gated on APPLYBOT_UI_ENABLED like every other
          ApplyBot surface.
        */}
        {APPLYBOT_UI_ENABLED && (
          <ApplyBotNeedsInputSection
            applications={applications}
            refreshToken={applyBotPausedRefreshToken}
            // Ticket 78a59aa: the count that makes a paused job part of
            // the queue panel directly above this section. It is reported
            // upward from here because this section is the only thing that
            // fetches the paused list -- see `applyBotPausedCount`'s own
            // comment for why the queue endpoint was left alone.
            // Ticket 3aa8f47 review fix: was `setApplyBotPausedCount`
            // directly. It still sets exactly that, and additionally
            // refetches the applications list when a card RESOLVES -- the
            // one ApplyBot state change the queue poll is structurally
            // unable to observe. See handleApplyBotPausedCountChange.
            onPausedCountChange={handleApplyBotPausedCountChange}
          />
        )}

        {/*
          Dashboard nudge (ticket 476f4a3): a DIFFERENT, separate nudge from
          EmptyState below -- shown only once there's at least one
          application (EmptyState already owns the zero-applications case),
          and only until application preferences are configured.

          As of ticket df4a5db, also suppressed once the user has clicked
          "No thanks" (applicationPreferencesNudgeDismissed) -- permanently,
          independent of applicationPreferencesConfigured ever becoming
          true. A user who never clicks "No thanks" keeps seeing this every
          time the original condition holds, unchanged.

          `=== false`, not falsy/`!...`: applicationPreferencesNudgeDismissed
          is null until its own GET resolves, same tri-state discipline as
          applicationPreferencesConfigured just above and for the same
          reason -- `!null` is `true`, so a falsy check would show the
          nudge for an already-dismissed user for as long as that GET is
          still in flight (a flash on every load) or forever if it fails
          (opus review, df4a5db).
        */}
        {APPLYBOT_UI_ENABLED &&
          applications.length > 0 &&
          applicationPreferencesConfigured === false &&
          applicationPreferencesNudgeDismissed === false && (
            <ApplicationPreferencesNudge onDismiss={handleDismissApplicationPreferencesNudge} />
          )}

        {applications.length === 0 ? (
          <EmptyState searchPreferencesConfigured={searchPreferencesConfigured} />
        ) : (
          <>
            {/*
              Ticket 7b83601: Nicole asked to judge the Gmail status-check
              and email-import preview (originally GmailScaffoldSection,
              ticket bc73c22; renamed EmailToolsSection by ticket 0022243,
              which also made the import half real) IN SITU on the real
              dashboard, with her real applications around it. Ticket
              2dd48a2 retired the UI flag that used to gate this -- the
              feature is fully integrated and shipping to every real user
              now.

              Ticket c8c57e9 added the condition that remains:
              `lastSearchRun !== null`. This is Nicole's explicit, repeated
              product requirement, independent of the flag that used to sit
              beside it: the section must not render until the user has a
              completed search run on record -- a brand-new account must
              reach "Run search now" before it reaches anything
              Gmail-related. A run that completed with
              `newApplicationCount: 0` still counts; this is deliberately
              not a result-count check, only a "has searched at all" one.

              Ticket e0eaaf8: placement is now SETTLED, not provisional --
              Nicole looked at this mounted below the status filter
              pills/search row and said explicitly she wants it ABOVE that
              whole block, as the first thing under the header region. This
              is no longer "somewhere sensible" pending her judgment; it is
              her judgment. Do not move this back below the filter block
              without a new ticket recording why.

              Ticket 733aaa1 (epic 7cb2f02): the recruiter-outreach entry
              point now renders INSIDE this section (in its one-button row,
              immediately right of "Update from email"), at Nicole's
              explicit request -- she wanted it beside that button, not in
              the header links column it used to live in. It was previously
              rendered unconditionally; moving it here puts it behind this
              same `lastSearchRun !== null` gate for the first time. That
              was reported to her as this move's consequence rather than
              decided here -- see ticket 733aaa1's own "one consequence she
              has NOT been told" section. Do not render a second copy of the
              entry point outside this gate to work around it.
            */}
            {lastSearchRun !== null && (
              <div className="mb-4" data-testid="dashboard-gmail-scaffold">
                {/*
                  Ticket f2cee54, fixed as part of 216a3b6's inverted import.
                  THIS LINE WAS THE BUG: `<EmailToolsSection />` with no props
                  at all, so when an import created an application there was no
                  channel by which this page could learn it happened, and
                  Nicole had to reload to see her own imports ("i have to
                  refresh to see the new applications in the searchable app
                  section below, which isn't ideal").

                  In the inverted flow the created applications ARE the
                  output, so that is no longer a papercut: without this the
                  feature does nothing visible at all. `onApplicationsChanged`
                  is a REQUIRED prop for exactly that reason -- making this
                  mistake a second time is now a compile error.

                  `refetchApplications` rather than a bespoke callback: it is
                  the same function `pollSearchStatus` and the dismiss-conflict
                  path already use, it is guarded against out-of-order
                  responses (ticket 0d3604f) and bounded by REQUEST_TIMEOUT_MS,
                  and it covers every reason the list can be stale -- a
                  creation, a status change, or a removal -- without this page
                  having to model which of those happened.
                */}
                <EmailToolsSection
                  onApplicationsChanged={refetchApplications}
                  onOpenRecruiterOutreach={() => setRecruiterOutreachOpen(true)}
                />
              </div>
            )}

            {/*
              No Card wrapper here (there briefly was one, to fix the
              pastel-badge-on-wrong-background bug -- see git history on
              this line): as of 2026-12-04's dot-on-neutral-pill rewrite,
              Badge always carries its own explicit bg-secondary
              background on the pill itself, so it renders correctly
              whether or not a Card sits behind it. Nicole also found the
              brown Card surface itself too heavy for this row once she
              saw it live, so it's removed rather than left in for no
              remaining reason.
            */}
            <div className="mb-4 flex flex-col gap-3">
              <StatusFilterPills
                meta={STATUS_META}
                counts={counts}
                active={statusFilter}
                onChange={setStatusFilter}
              />
              <div className="flex flex-wrap items-center gap-3">
                <input
                  type="search"
                  value={search}
                  onChange={(event) => setSearch(event.target.value)}
                  placeholder="Search by company or role..."
                  aria-label="Search applications by company or role"
                  data-testid="application-search"
                  className="h-9 w-full rounded-md border border-border bg-background px-3 text-sm text-foreground placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring sm:w-64"
                />
                <SortOrderToggle active={sortOrder} onChange={setSortOrder} />
              </div>
              {/*
                Ticket aea524a: `pollOutstandingScores`'s own episode ended
                (its SCORE_REFETCH_TIMEOUT_MS deadline passed) with at
                least one checked pair still unscored. Same small,
                dismissable-by-ignoring text-line posture as
                `search-status-uncertain` elsewhere on this page -- this is
                the score-polling loop's equivalent of that message, placed
                here (next to the Best match/Newest toggle) rather than
                near "Run search now" because this is about SCORES, a
                condition entirely independent of whether a search run is
                or was in progress.
              */}
              {/*
                Ticket 00dbaee: shown INSTEAD OF (not alongside)
                `score-refetch-stalled` below when it applies --
                `noScoreAndNoSweep`'s own doc comment above covers exactly
                what it means and why it's scoped to the wholesale case.
                This is the immediate, honest read; `score-refetch-stalled`
                stays as the fallback for a partial straggler that
                genuinely never resolves within that loop's own ten-minute
                budget.
              */}
              {noScoreAndNoSweep ? (
                <p data-testid="no-score-no-sweep" className="text-xs text-muted-foreground">
                  No scores yet, and nothing is currently scoring them -- Run search now (above)
                  will.
                </p>
              ) : scoreRefetchStalled ? (
                <p data-testid="score-refetch-stalled" className="text-xs text-muted-foreground">
                  Having trouble checking for new scores -- try refreshing in a bit.
                </p>
              ) : null}
            </div>

            {/*
              Ticket 01c4324 pulled the "How well did your resume(s)
              score against this job?" question out of every card into a
              single left-aligned header rendered here, above the whole
              list. Ticket 03840dc reverts that: Nicole saw the header
              live and said plainly she preferred the per-card, centred
              version she'd had before -- a decision made with the two
              renders actually in front of her, unlike the question that
              removed it. The sentence is back inside ResumeScoreBars
              (see that component's own doc comment), unconditional, on
              every card with scored resumes. There is no list-level copy
              of it any more; do not add one back for density reasons
              alone without her raising it first.
            */}

            {visibleApplications.length === 0 ? (
              <p
                data-testid="application-list-empty"
                className="py-10 text-center text-sm text-muted-foreground"
              >
                {emptyResultsMessage}
              </p>
            ) : (
              <motion.div
                initial="hidden"
                animate="visible"
                variants={{
                  hidden: {},
                  visible: { transition: { staggerChildren: 0.04 } },
                }}
                className="flex flex-col gap-1"
                data-testid="application-list"
              >
                {/*
                  Ticket 60ddc47: one ErrorBoundary PER ROW, not one around
                  this whole list. A throw inside a single application's
                  render (contract drift between the deployed web bundle
                  and the API -- see ticket 9f4da16, fixed by commit
                  6d1d223, for a real instance) must cost that one row, not
                  every other row and not the search box above. A boundary
                  wrapping the whole
                  `<motion.div data-testid="application-list">` (or higher)
                  would "fix" the crash by replacing the entire list with
                  one fallback -- that's the exact anti-pattern the ticket
                  calls out as not actually solving the problem.

                  `key` moves from ApplicationRow onto ErrorBoundary: it's
                  the outer element React actually diffs against this
                  array, and it doubles as the only thing that resets a
                  tripped boundary -- see ErrorBoundary's own doc comment
                  on "no automatic recovery". Since this key is already
                  `application.id`, a row that starts throwing stays failed
                  for as long as that same application occupies this slot,
                  which is the one that has reproducibly been true.

                  ErrorBoundary renders `children` with NO wrapper element
                  on the happy path (see its own doc comment, and
                  ErrorBoundary.test.tsx's "no extra DOM element" case,
                  which asserts this directly by diffing rendered
                  `innerHTML` against the unwrapped children) -- so this
                  introduces zero new DOM nodes into `application-list`'s
                  flex layout when nothing throws, and therefore changes
                  nothing about this list's flex geometry on the happy
                  path.
                */}
                {visibleApplications.map((application) => (
                  <ErrorBoundary
                    key={application.id}
                    fallback={
                      <div
                        data-testid="application-row-error"
                        className="rounded-md border-l-4 border-l-transparent py-2 pl-3 pr-2 text-sm text-muted-foreground"
                      >
                        This application couldn't be displayed.
                      </div>
                    }
                  >
                    <ApplicationRow
                      application={application}
                      // `=== true`, not the raw nullable value: `null` ("not
                      // loaded yet") and `false` ("confirmed unconfigured")
                      // must both render "Apply for me" disabled -- same
                      // "never mistake null for a real answer" posture as
                      // the nudge's own render condition above.
                      applicationPreferencesConfigured={applicationPreferencesConfigured === true}
                      // Ticket b3235ef: GLOBAL across every row on this
                      // page, not per-application -- see isApplyBotBusy's
                      // own comment below for why that is deliberate, not
                      // an accident of reusing one value for two rows'
                      // buttons. `applyBotQueue` is null until its own
                      // fetch resolves, same "null is not a real answer"
                      // posture as applicationPreferencesConfigured just
                      // above -- not-yet-loaded reads as not-busy, same as
                      // every row defaulting to "Apply with ApplyBot"
                      // before this page knows otherwise.
                      isApplyBotBusy={isApplyBotBusy}
                      // Ticket c7b29e1: the PER-APPLICATION half of the
                      // same queue data -- does THIS row's own
                      // application have a queued/running job right now.
                      // `?? false` for the same "not-yet-loaded reads as
                      // not-queued" reason as `isApplyBotBusy` above.
                      isApplyBotQueuedForThisApplication={
                        applyBotQueue?.applicationIds.includes(application.id) ?? false
                      }
                      onApplyBotEnqueued={handleApplyBotEnqueued}
                      onMarkedNotInterested={handleMarkedNotInterested}
                      onStatusConflict={refetchApplications}
                      onEditJobDescription={setJobDescriptionApplication}
                      onTailorResume={setTailoringApplication}
                      tailoredResumeRefreshSignal={tailoredResumeRefreshSignal}
                    />
                  </ErrorBoundary>
                ))}
              </motion.div>
            )}
          </>
        )}
      </div>
      {/*
        Ticket da7ec2e: rendered as a sibling of the page's own content div,
        not nested inside either `motion.div` above -- both of those animate
        `transform` (the header's `y`, the list's stagger), and a `fixed`
        descendant of a transformed ancestor is positioned relative to THAT
        ancestor instead of the viewport. Sitting here means the dialog's
        own `fixed inset-0` always covers the real viewport, regardless of
        where either animation is mid-flight.
      */}
      {tailoringApplication ? (
        <TailoredResumeDialog
          /* PREFIXED, not the bare application id (ticket b42b56b,
             2026-12-30; RE-EXAMINED by `c0e33b2` the same day rather than
             removed with the rest of the stacking). This dialog and
             JobDescriptionDialog below are siblings in the same children
             list, and two bare `key={application.id}` values collide if both
             are ever mounted at once -- React warns that children "may be
             duplicated and/or omitted", and nothing visible breaks, which is
             why it needs an assertion rather than an eyeball.

             WHY THESE SURVIVED A TICKET THAT DELETED THE STACKING. `c0e33b2`
             removed the only path that OFFERED both at once (the edit button
             in this dialog's own header). It did not make both-at-once
             unreachable: this page has no focus trap (ticket `045b797`,
             finding 1), and since `c0e33b2` a hand-described row carries BOTH
             the "Tailor resume" and "Edit job description" buttons, so a
             keyboard user can leave this dialog, reach that row's own edit
             button behind the backdrop and activate it -- both dialogs
             mounted, same application id. Measured by mutation, not assumed:
             reverting both prefixes turns the duplicate-key test in
             DashboardPage.test.tsx red on exactly that path. They become
             genuinely dead the day `045b797` lands a trap; until then they
             cost two string literals. */
          key={`tailoring-${tailoringApplication.id}`}
          application={tailoringApplication}
          onClose={() => {
            /* NO GUARD HERE ANY MORE (ticket `c0e33b2`). What stood here was
               `if (jobDescriptionApplication) return;` -- b42b56b's swallow of
               a close that would have destroyed an Opus-funded suggestion set
               while the editor it opened sat on top. It went with the stacking
               it served: this dialog no longer opens the editor, so the state
               it keyed on is no longer one this page puts a user into.

               AND IT WAS NOT FREE. While it was live, this dialog's own
               "Close" button was present, enabled, keyboard-reachable and did
               nothing whenever the editor was open -- the clickable-but-inert
               class of `c5a5100`, measured by the `opus` reviewer of
               `a5ad779` and filed as `045b797`'s second finding. Removing the
               guard is what retires that dead control -- ONE of `045b797`'s
               three findings, not most of it. (Corrected by the fable review
               of c0e33b2, which measured that the other two survive: there is
               still no focus trap -- which is precisely why the key prefixes
               above stay -- and `RecruiterOutreachPane` still has no focus
               management at all.)

               The residual case is honestly stated rather than re-guarded: a
               keyboard user who fights their way back here while an editor is
               open (the same no-trap path the key prefixes above describe)
               can still close this dialog underneath it. That is the focus
               trap's job in `045b797`, not a swallow's. */
            setTailoringApplication(null);
            // Ticket 900a49f: a close (whether or not it generated a file)
            // is the only moment this page knows to re-check -- see
            // `tailoredResumeRefreshSignal`'s own doc comment above.
            setTailoredResumeRefreshSignal((signal) => signal + 1);
          }}
        />
      ) : null}
      {/* Ticket b42b56b: same "sibling of the page's content div, not nested
          inside the animated motion.div" reasoning as TailoredResumeDialog's
          own comment just above.

          `onSaved` REFETCHES, and that is not cosmetic: saving a description
          flips this row's `hasPosting` from false to true, and that field is
          what gates "Tailor resume", the per-resume score bars, and -- since
          ticket `c0e33b2` -- this button's own label ("Add job description"
          becomes "Edit job description" on the row just saved). Without the
          refetch the row would keep rendering its pre-save capabilities until
          something else happened to reload the page. */}
      {jobDescriptionApplication ? (
        <JobDescriptionDialog
          /* Prefixed for the same reason as TailoredResumeDialog's key just
             above -- see that comment, including why `c0e33b2` kept both. */
          key={`job-description-${jobDescriptionApplication.id}`}
          application={jobDescriptionApplication}
          onClose={() => setJobDescriptionApplication(null)}
          onSaved={() => {
            void refetchApplications();
          }}
        />
      ) : null}
      {/* Ticket faa49d9: same "sibling of the page's content div, not
          nested inside the animated motion.div" reasoning as
          TailoredResumeDialog's own comment just above -- a `fixed`
          descendant of a transformed ancestor positions against that
          ancestor, not the viewport. */}
      {recruiterOutreachOpen ? (
        <RecruiterOutreachPane onClose={() => setRecruiterOutreachOpen(false)} />
      ) : null}
    </main>
  );
}

/**
 * One row per application: company + role on one line, status badge
 * inline -- no card chrome (no border/shadow/padding-heavy container).
 * Replaces the old grid-of-cards ApplicationCard (ticket 00bd656).
 *
 * Every status gets a visible accent (a solid left border in that status's
 * own STATUS_COLOR_HEX color, via STATUS_ROW_ACCENT_CLASS, plus a faint
 * tinted background in the same color) -- see statusVisuals.ts for why
 * that map's values are literal strings, not built from STATUS_COLOR_HEX
 * dynamically. Originally (pre-ticket ce4e2a0) this accent was
 * backlog-only (#caa569): backlog is still additionally sorted first by
 * the caller, so "stuck waiting on Nicole specifically" still gets both
 * position AND a prominent color -- but NOT, contrary to what this comment
 * previously claimed, "the most attention-grabbing color in the palette":
 * against this app's real (always-dark, #171513) background, backlog's
 * ~7.89:1 contrast is outranked by applied, heard_back and interviewing's
 * un-tonedown contrast. See statusVisuals.ts's STATUS_ROW_ACCENT_CLASS
 * comment for the full before/after reasoning -- applied in particular was
 * the actual highest-contrast (~15.07:1, the brightest border on the whole
 * dashboard, not backlog) until Nicole approved toning it down to ~6.03:1 (`/60`).
 * Every other status now gets its own accent too, instead of the flat
 * border-l-transparent it used to fall back to. A null or unrecognized
 * status (see the comment on `meta` below) still falls back to
 * border-l-transparent -- this build has no color to use for a status it
 * doesn't know about.
 */
export function ApplicationRow({
  application,
  applicationPreferencesConfigured,
  isApplyBotBusy = false,
  isApplyBotQueuedForThisApplication = false,
  onApplyBotEnqueued = () => {},
  onEditJobDescription = () => {},
  onMarkedNotInterested,
  onStatusConflict,
  onTailorResume = () => {},
  tailoredResumeRefreshSignal = 0,
}: {
  application: ApplicationResponse;
  /**
   * Ticket ae8519d: whether GET /application-preferences's `configured`
   * flag is true for the signed-in user -- the exact same signal 476f4a3
   * wired up for the dashboard nudge (DashboardPage's
   * `applicationPreferencesConfigured` state), passed down rather than
   * re-fetched here. "Apply for me" renders disabled until this is true;
   * it never fetches this itself, so there is exactly one
   * GET /application-preferences call per page load, not one per row.
   */
  applicationPreferencesConfigured: boolean;
  /**
   * Ticket 143a3ec, wired to a real value by b3235ef: drives ONLY the
   * apply button's label -- "Apply with ApplyBot" when false, "Add to
   * ApplyBot queue" when true. GLOBAL across every row (see
   * DashboardPage's own `isApplyBotBusy` comment at its one real call
   * site), not this row's own application -- this row has no way to know
   * that on its own. Defaults to false so the many existing tests that
   * mount this row directly don't all need to pass it.
   */
  isApplyBotBusy?: boolean;
  /**
   * Ticket c7b29e1: the PER-APPLICATION complement to `isApplyBotBusy`
   * above -- true exactly when THIS row's own application has a queued
   * or running ApplyBot job right now. DashboardPage computes this from
   * the same GET /applybot/jobs/queue response as `isApplyBotBusy`, which
   * as of that ticket also carries `applicationIds` for exactly this
   * purpose -- see that response type's own doc comment in
   * packages/shared. Defaults to false for the many existing tests that
   * mount this row directly.
   *
   * TICKET 3aa8f47 DEMOTED THIS from "the" per-application source to the
   * FASTER of two. `application.activeApplyBotJob` on the list response is
   * now authoritative (it covers `needs_human` as well, which this can
   * never report), and this remains only because a press refreshes the
   * queue endpoint without refetching the list -- so for the seconds
   * between a press and the next list poll, this is the only thing that
   * knows. Both feed applyBotRowBlockedReason; see its doc comment.
   */
  isApplyBotQueuedForThisApplication?: boolean;
  /**
   * Ticket b3235ef: fired after ANY outcome of a press on this row's own
   * apply button (enqueued, already-queued, or the needs_human 409) --
   * see handleApplyWithApplyBot below. DashboardPage uses this to
   * re-check the page-wide queue status immediately rather than waiting
   * for its own poll tick, so `isApplyBotBusy` (and the queue display)
   * update right away. Defaults to a no-op, same "optional, harmless
   * default" posture as `onTailorResume` below, for the many existing
   * tests that mount this row directly.
   */
  onApplyBotEnqueued?: () => void;
  /**
   * Ticket b42b56b: opens JobDescriptionDialog for THIS application. Owned by
   * DashboardPage (one dialog for the whole page) for exactly the reason
   * `onTailorResume` below is -- only one can be open at a time, and the save
   * has to outlive this row's own render. Defaults to a no-op, same posture as
   * the two handlers around it, so the many existing tests that mount this row
   * directly don't all need updating for a button they aren't exercising.
   */
  onEditJobDescription?: (application: ApplicationResponse) => void;
  onMarkedNotInterested: (applicationId: string, event: ApplicationStatusEventResponse) => void;
  /** Called on a 409 (ineligible_status) response -- see its definition in DashboardPage for why. */
  onStatusConflict: () => Promise<void>;
  /**
   * Ticket da7ec2e: opens TailoredResumeDialog for THIS application. Owned
   * by DashboardPage (one dialog instance for the whole page, not one per
   * row) so only one can ever be open at a time -- see that component's own
   * doc comment for why the suggestion round trip has to live for the
   * dialog's lifetime rather than this row's. Defaults to a no-op, same
   * "optional, with a harmless default" pattern as `isApplyBotBusy` above,
   * so the many existing tests that mount this row directly (rather than
   * through DashboardPage, which always passes a real handler) don't all
   * need updating for a button they aren't exercising.
   */
  onTailorResume?: (application: ApplicationResponse) => void;
  /**
   * Ticket 900a49f: bumped by DashboardPage every time the tailoring
   * dialog closes, so this row knows to re-check GET
   * /applications/:id/tailored-resume for a file that may not have
   * existed the last time this effect ran. Defaults to 0 (never changes)
   * for the many existing tests that mount this row directly rather than
   * through DashboardPage -- same "optional, harmless default" posture as
   * `onTailorResume` above.
   */
  tailoredResumeRefreshSignal?: number;
}) {
  const [isSubmitting, setIsSubmitting] = useState(false);
  // Ticket 900a49f: whether a tailored resume already exists for THIS
  // application, read from the reviewed GET /applications/:id/tailored-
  // resume endpoint. `null` covers both "hasn't answered yet" and "none
  // exists" -- this row renders nothing extra in either case, so there is
  // no need for a third state to distinguish them (contrast
  // `applicationPreferencesConfigured` on DashboardPage, which DOES need
  // that distinction because it gates a visible nudge).
  const [tailoredResume, setTailoredResume] = useState<TailoredResumeResponseDto | null>(null);

  // `tailoredResumeRefreshSignal` is read only to re-run this effect on
  // every dialog close (see its own doc comment on DashboardPage) -- its
  // VALUE is never otherwise used here, which is exactly why biome flags
  // it as unnecessary below; it is necessary as a re-run trigger, not as a
  // value this effect reads.
  // biome-ignore lint/correctness/useExhaustiveDependencies: tailoredResumeRefreshSignal is a deliberate re-run trigger (see comment above), not a value read by this effect.
  useEffect(() => {
    let cancelled = false;
    (async () => {
      const result = await getTailoredResume(application.id);
      if (cancelled) return;
      setTailoredResume(result.ok ? result.data : null);
    })();
    return () => {
      cancelled = true;
    };
  }, [application.id, tailoredResumeRefreshSignal]);
  // Shown inline rather than silently retried or swallowed -- a failed
  // dismiss (network blip, the application having moved to an ineligible
  // status in another tab since this page loaded, etc.) must not look like
  // it succeeded.
  const [actionError, setActionError] = useState<string | null>(null);

  // "Apply with ApplyBot" (ticket ae8519d, made real by b3235ef): a brief,
  // self-dismissing confirmation of what the button's own press actually
  // did -- not a toast library, there isn't one in this app (confirmed by
  // searching the codebase; see App.tsx's drag-drop-guard comment -- "no
  // hint, no toast" -- for the same conclusion reached independently
  // there), and one row's own click feedback doesn't need one built just
  // for this. This is NOT the "pretty unsettling" announcement 633c31a
  // warns against (DashboardPage's queue display and ApplyBotNeedsInput-
  // Section are both built to that standard separately) -- it is direct
  // feedback on the user's OWN just-performed action, the same category
  // as `actionError` below reporting a failed "Not interested", not the
  // app narrating its own activity at the user unprompted.
  const [applyBotMessage, setApplyBotMessage] = useState<string | null>(null);
  const applyBotMessageTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const [isApplyBotSubmitting, setIsApplyBotSubmitting] = useState(false);

  useEffect(() => {
    return () => {
      if (applyBotMessageTimerRef.current !== undefined) {
        clearTimeout(applyBotMessageTimerRef.current);
      }
    };
  }, []);

  const status = application.currentStatus;
  // Indexing with a value JSON actually sent, not the type-level
  // guarantee: STATUS_META is exhaustive against *this build's*
  // ApplicationStatus, but a deployed web bundle can lag behind a newer
  // apps/api that already returns a status this map doesn't know about
  // yet. In that case `meta` is genuinely undefined at runtime even though
  // TypeScript thinks every ApplicationStatus is covered.
  const meta = status ? STATUS_META[status] : null;
  // null means "no status events yet" (a real, distinct state); an
  // unmapped non-null status means "this page doesn't recognize that
  // status," which must not be displayed the same way -- showing "No
  // status yet" for it would misreport an application that does have a
  // status as having none.
  const label = status === null ? "No status yet" : (meta?.label ?? status);
  // Same forward-compat reasoning as `meta` just above: STATUS_ROW_ACCENT_CLASS
  // is exhaustive against *this build's* ApplicationStatus, but a runtime
  // status this build doesn't recognize yet (or null, "no status events
  // yet") must not guess a color -- it falls back to border-l-transparent,
  // same as today, via the `?? "border-l-transparent"` below.
  const accentClass = status ? STATUS_ROW_ACCENT_CLASS[status] : undefined;
  // Ticket f1c6cc0: only offered pre-apply (backlog/needs_action) -- this
  // is "I don't want this one", not "withdraw an application I already
  // sent" (a different, harder question this ticket deliberately doesn't
  // solve).
  const isDismissible = status !== null && DISMISSIBLE_STATUSES.includes(status);
  // Ticket ae8519d: same set as `isDismissible` today (see
  // APPLY_FOR_ME_STATUSES's doc comment above for why this is a separate
  // constant/boolean rather than literally reusing `isDismissible`) --
  // "Apply for me" only makes sense on a row nothing has been sent for
  // yet.
  const showApplyForMe = status !== null && APPLY_FOR_ME_STATUSES.includes(status);
  // Ticket 3aa8f47: WHY that button is disabled, when it is -- null when
  // ApplyBot is not holding this application. See
  // applyBotRowBlockedReason's doc comment for the two sources and why both
  // are read. `application.activeApplyBotJob` is read defensively (`??
  // null`): a deployed web bundle can be newer than the JSON a cached or
  // older apps/api returned, and an absent field must mean "nothing known
  // to be blocking", exactly like `null` -- never `undefined` leaking into
  // a truthiness test.
  // Ticket 843d8d9. Computed here rather than inline in the JSX so the
  // "nothing to say" case is a single null check at the one place that
  // renders it -- see applyBotLastRunSentence for what null covers.
  const applyBotLastRunText = applyBotLastRunSentence(application.lastApplyBotOutcome);
  const applyBotBlockedReason = applyBotRowBlockedReason(
    application.activeApplyBotJob ?? null,
    isApplyBotQueuedForThisApplication,
  );
  // Ticket f33049c: only on an eligible (not-yet-applied) row, AND only when
  // this application actually has a posting URL to open -- some
  // applications (e.g. manually entered without a URL, or rows from before
  // this field was ever populated) have `jobUrl: null`, and there is
  // nothing for this button to do in that case. Not rendered disabled in
  // that case (unlike "Apply for me", which disables rather than hides,
  // because its gate -- application preferences -- is expected to resolve
  // true soon after a user configures them): a missing jobUrl on a given
  // row is permanent, not a "not loaded yet" state, so hiding it entirely
  // is the more honest rendering.
  //
  // `!= null` (loose), not `!== null`: a stale/malformed cached response
  // could hand this `undefined` rather than a real `null`, and that must
  // be treated the same as "no URL" -- not as "present." AND `isHttpUrl`
  // (opus review, security finding): `jobUrl` is untrusted ingestion data
  // (see that function's doc comment), so a non-http(s) scheme -- most
  // dangerously `javascript:` -- must hide this button entirely rather
  // than render a clickable link for it.
  const showApplyManually =
    status !== null &&
    APPLY_MANUALLY_STATUSES.includes(status) &&
    application.jobUrl != null &&
    isHttpUrl(application.jobUrl);
  // Ticket 0483591: see TAILORING_INELIGIBLE_STATUSES's own doc comment.
  // `status === null` ("no status events yet") is NOT terminal -- it's
  // offered there, same as every other non-terminal status -- so this
  // only excludes a CONFIRMED terminal status, not an unknown one.
  //
  // Ticket 6b20ce5: ALSO requires `application.hasPosting`. Tailoring
  // reads the same application_postings snapshot scoring does (see
  // apps/api/src/resumes/tailored-routes.ts's "no_posting" 409), so a row
  // with none can only ever fail -- the exact dead-button shape this
  // ticket exists to close. Hidden, not disabled, same posture as the
  // terminal-status case just above and `showApplyManually`'s missing-
  // jobUrl case: a missing posting is permanent for this row, not a
  // "resolves soon" state.
  const showTailorResume =
    application.hasPosting && (status === null || !TAILORING_INELIGIBLE_STATUSES.includes(status));
  /**
   * Ticket b42b56b: the entry point into the job-description editor.
   *
   * GATED ON STATUS **AND ON "NO POSTING, OR NO URL"** -- DECIDED 2026-12-30
   * (Nicole, ticket `c0e33b2`), replacing b42b56b's `!hasPosting` gate hours
   * after it shipped. The sentence that stood here, now WITHDRAWN rather than
   * deleted so a reader who remembers it can see it go: *"it is now the exact
   * inverse of `showTailorResume` just above."* It is not, deliberately -- see
   * the last paragraph but one.
   *
   * WHAT SHE REMOVED, and the hole it left: b42b56b paired `!hasPosting` with
   * an edit path inside the tailoring dialog (see that component's own header
   * for her words on it). But `hasPosting` means "has a posting row", and
   * **the save creates one** -- PUT /applications/:id/job-description answers
   * `hasPosting: true` -- so under `!hasPosting` this button disappeared the
   * moment it was used, and b42b56b's own criterion, "a user who pastes the
   * wrong thing can fix it", was met only by the placement she removed.
   *
   * WHAT SHE CHOSE INSTEAD: *"show the button on rows with no posting AND on
   * rows she described by hand."* `|| jobUrl == null` is that second half, and
   * it is a **proxy**: nothing in the list response says "a human typed this."
   * The four shapes, measured against the writers rather than reasoned about
   * (every INSERT/UPDATE of `applications.job_url` and `application_postings`
   * in apps/api was read for this):
   *
   *   hasPosting | jobUrl | written by                           | button
   *   -----------+--------+--------------------------------------+-------
   *   false      | null   | the email importer, whose INSERT     | ADD
   *              |        | passes a literal NULL for job_url    |
   *   false      | url    | the tracker-import script, the only  | ADD
   *              |        | writer that makes a row with a URL   |
   *              |        | and no posting                       |
   *   true       | null   | THE SAVE, on a row that had no URL   | EDIT
   *              |        | -- the hand-described row            |
   *   true       | url    | live search (it writes both in one   | none
   *              |        | transaction), ed55128's upgrade, or  |
   *              |        | the tracker import's URL backfill    |
   *
   * The fourth row is the one Nicole asked to stay clean, and the second is
   * why this is not simply `jobUrl == null`: that one-condition form would
   * drop the button from a URL-carrying row with no posting -- a row `main`
   * offers it on today, with no other way to become scorable.
   *
   * WHAT THE PROXY MISSES, stated rather than hidden: a hand-described row
   * that a LATER live search matches has `job_url` written onto it by
   * ed55128's upgrade-in-place (createApplicationFromSearch), which keeps the
   * typed description and from then on reads exactly like a search-sourced
   * row -- so its edit path is gone. The fable review of c0e33b2 found a
   * SECOND writer with the same outcome, which this comment first missed:
   * `scripts/import-tracker.ts`'s `updateApplicationJobUrl` backfills a URL
   * onto any `job_url IS NULL` row matching company+role, whether or not it
   * has a posting. The email half of the same worry does NOT
   * apply: the importer cannot write a URL at all. Closing the rest needs a
   * real signal in the list response (an explicit `descriptionSource`, or "the
   * posting exists and has no job_url") -- an API change this ticket
   * deliberately did not make.
   *
   * NOT THE COMPLEMENT OF `showTailorResume` ANY MORE, and that is the one
   * property b42b56b bought with the shape above. A hand-described row
   * (`true`/`null`) renders **both** buttons, which is right -- both actions
   * genuinely are available on it. So the cluster's direct-child count depends
   * on `jobUrl` as well as `hasPosting`; both cluster guards were re-derived
   * against the four shapes above rather than bumped, and the enumeration is
   * in DashboardPage.test.tsx beside each count. What DOES survive is
   * b42b56b's "per-row maximum still four": the shape that gains this button
   * is exactly the shape that drops "Apply manually", since that one needs a
   * `jobUrl` and this one needs the absence of it.
   *
   * `== null` (loose), not `=== null`, for exactly the reason
   * `showApplyManually` above uses `!= null`: a stale or malformed cached
   * response could hand this `undefined`, and treating that as "no URL" errs
   * toward offering an edit path rather than hiding one.
   *
   * On status, with the same set and the same reasoning as `showTailorResume`
   * just above (TAILORING_INELIGIBLE_STATUSES): a description's only payoff is
   * scoring and tailoring, and on a rejected, closed or not-interested row
   * there is nothing left to score FOR. That also leaves every terminal row's
   * geometry byte-for-byte as ticket e270207 left it -- the badge-break
   * condition below is unchanged for them, so no dismissed row grows a button
   * row it did not have.
   */
  const showJobDescription =
    (!application.hasPosting || application.jobUrl == null) &&
    (status === null || !TAILORING_INELIGIBLE_STATUSES.includes(status));

  /**
   * Ticket c811d4a, DECIDED 2026-12-29 (git-bug comment `cf8d191`,
   * correcting an earlier accidental answer recorded as `c78f1e1`):
   * **responsive, not unconditional.** At >=720px the status badge and
   * tailored-résumé icon sit right-justified on the TITLE row (see
   * `application-row-title-meta` below) and this cluster is buttons
   * only. Below 720px the layout is -- deliberately -- exactly what
   * shipped on `main` before this ticket: this flag, and the
   * `basis-full` break span it gates (ticket e270207), are both back in
   * force for that case, with the badge and icon rendered a second time
   * as this cluster's own trailing children (see the
   * `min-[720px]:hidden` duplicates further down).
   *
   * WHY 720 and not a stock `sm:`/`md:` breakpoint: the adversarial
   * review's width sweep (comment `c583131`) found Nicole's real
   * 78-character company+role title still gains a line from 580px to
   * 700px, and the `needs_action` + tailored case is clean only from
   * 720px up. A named breakpoint (640/768) would land inside that dead
   * zone, so this uses Tailwind's arbitrary `min-[720px]:` variant --
   * this project's `tailwind.config.ts` defines no custom `screens` key
   * and no other `min-[...]` convention exists yet, so there was nothing
   * to reuse and nothing this introduces conflicts with.
   *
   * WHY duplicate the badge/icon instead of reparenting one instance:
   * the review's own measurement (confirmed again by this pass) showed
   * the badge must be a REAL flex sibling inside whichever container is
   * keeping it clear of overflow -- `shrink-0` beside the title's
   * `min-w-0`/`flex-wrap` text block above 720, and AFTER a forced
   * `basis-full` break inside the actions cluster below 720. Those are
   * two different DOM parents; CSS alone cannot move one element between
   * two sibling containers (`order`/`position` cannot do it without
   * breaking the very overflow guarantees both designs depend on), so
   * each copy is a real element, visible in exactly one of the two
   * regimes via `hidden`/`min-[720px]:hidden`, and inert (zero box, zero
   * contribution to the other side's flex `gap`) in the other. The
   * NARROW copies carry a `-narrow` testid suffix so they stay
   * independently addressable from the canonical (>=720px) ones below --
   * jsdom does not evaluate `min-[720px]:` at all, so both copies are
   * always literally present in the test DOM regardless of viewport;
   * only a real browser's media query decides which one actually paints.
   */
  const showActionsBadgeBreak =
    isDismissible || showApplyForMe || showApplyManually || showTailorResume || showJobDescription;

  /**
   * THE REAL THING (ticket b3235ef), replacing ae8519d/143a3ec's
   * scaffolding: POSTs /applications/:id/applybot-jobs for THIS
   * application -- "pressing it is how the user tells us this is an
   * application they want ApplyBot to do," never inferred from anything
   * else. Only reachable while the button is enabled; while
   * `applicationPreferencesConfigured` is false or a request is already
   * in flight, the native `disabled` attribute below means this never
   * fires at all (standard disabled-button behavior), so this function
   * doesn't need its own re-entrancy guard.
   *
   * All three non-crash outcomes show a brief, self-dismissing line
   * (never a toast/announcement -- see `applyBotMessage`'s own doc
   * comment above) and call `onApplyBotEnqueued` so the page-wide queue
   * display and every OTHER row's busy label update immediately:
   *
   *   enqueued/already-queued  "Added to ApplyBot's queue." either way --
   *                            this is the real double-press guarantee
   *                            (the server's ON CONFLICT, not this
   *                            button going disabled) reaching the user
   *                            as one consistent, honest message rather
   *                            than distinguishing "queued" from
   *                            "already was" for no reason the user
   *                            would care about.
   *   needs_human (409)        TWO distinct messages, branched on the
   *                            response's `error` CODE, not on `message`
   *                            text the server sent -- see
   *                            enqueueApplyBotJob's own doc comment in
   *                            api.ts for why trusting a server-supplied
   *                            sentence was exactly the bug a prior
   *                            review round found here: a first pass
   *                            gave the two needs_human cases different
   *                            messages at the HTTP layer but collapsed
   *                            them to the SAME code, so this handler
   *                            had no way to tell them apart and always
   *                            rendered its own hardcoded "Needs your
   *                            input" sentence -- even for the
   *                            post-boundary case, where that section
   *                            provably does not contain the job. Now:
   *                              "needs_human" (pre-submit pause) names
   *                              "Needs your input" by name, since that
   *                              is literally where this application's
   *                              own stuck job lives.
   *                              "needs_human_unknown_submit"
   *                              (post-boundary) says ApplyBot can't
   *                              tell whether it submitted, and names no
   *                              section -- there is nowhere to send the
   *                              user yet.
   *   anything else            a plain retry message -- same posture as
   *                            `handleNotInterested`'s own catch-all
   *                            below.
   */
  async function handleApplyWithApplyBot() {
    setIsApplyBotSubmitting(true);
    const result = await enqueueApplyBotJob(application.id);
    setIsApplyBotSubmitting(false);

    let message: string;
    let shouldRefreshQueue: boolean;
    if (result.ok) {
      message = "Added to ApplyBot's queue.";
      shouldRefreshQueue = true;
    } else if (result.error === "needs_human") {
      message =
        'This application is already paused, waiting on your answer -- see "Needs your input" above.';
      shouldRefreshQueue = true;
    } else if (result.error === "needs_human_unknown_submit") {
      message =
        "ApplyBot isn't sure whether a previous attempt for this application went through -- it can't be queued again until that's sorted out, which isn't possible from here yet.";
      shouldRefreshQueue = true;
    } else {
      message = "Couldn't queue ApplyBot for this one just now. Try again.";
      shouldRefreshQueue = false;
    }

    setApplyBotMessage(message);
    if (applyBotMessageTimerRef.current !== undefined) {
      clearTimeout(applyBotMessageTimerRef.current);
    }
    applyBotMessageTimerRef.current = setTimeout(() => {
      setApplyBotMessage(null);
      applyBotMessageTimerRef.current = undefined;
    }, 4000);

    if (shouldRefreshQueue) onApplyBotEnqueued();
  }

  async function handleNotInterested() {
    setIsSubmitting(true);
    setActionError(null);
    const result = await markNotInterested(application.id);
    setIsSubmitting(false);
    if (!result.ok) {
      if (result.status === 409) {
        // Stale assumption, not a transient failure -- this application's
        // eligibility already changed (another tab, an email-derived
        // update, ...) by the time this click fired. A plain "try again"
        // would just 409 again against that same stale snapshot, so this
        // refreshes the whole list from the server instead: the badge and
        // button above update to match reality, and the message says so
        // rather than inviting a retry that can't succeed.
        setActionError("This application's status changed elsewhere -- refreshing...");
        try {
          await onStatusConflict();
        } finally {
          // Clear the stale message once the refetch settles -- whether it
          // succeeded (the badge/button above now reflect reality) or
          // failed (a plain "try again" is the more honest message at that
          // point, not this one, which implies a refresh that already
          // happened).
          setActionError(null);
        }
        return;
      }
      setActionError("Couldn't update this one -- try again?");
      return;
    }
    onMarkedNotInterested(application.id, result.data);
  }

  return (
    <motion.div
      variants={{ hidden: { opacity: 0, y: 6 }, visible: { opacity: 1, y: 0 } }}
      transition={{ duration: 0.2 }}
      data-testid="application-row"
      data-status={status ?? "none"}
      className={cn(
        "flex flex-col rounded-md border-l-4 py-2 pl-3 pr-2",
        accentClass ?? "border-l-transparent",
      )}
    >
      {/*
        Ticket ad1d910: the title and the control cluster are now ALWAYS
        stacked (`flex-col`), title row then actions row -- not, as they
        were under d2449cf/43d44d0, two items sharing one flex row with
        the title wrapping internally and the actions cluster squeezed
        into whatever width was left beside it. That sharing was exactly
        Nicole's complaint: a card's rendered button layout (how many rows
        the five controls split across) depended on that card's own job
        title length, so otherwise-identical cards looked different --
        her screenshot showed a short "Backend Engineer" title fitting all
        five buttons on one line while two long titles pushed "Tailor
        resume"/"Delete" onto a visible second row.

        Stacking removes the dependency structurally: the actions cluster
        now always gets the row's FULL width to wrap its own children
        within (via its own `flex-wrap`, unchanged below), regardless of
        how long or short the title is or how many lines it takes. Two
        cards with different titles now wrap their buttons identically,
        because the buttons are no longer competing with the title for
        horizontal space at all.

        This also resolves the two narrow-viewport bugs in the same
        family (d2449cf, d399571) at least as well as the row-sharing
        design did: the actions cluster now has MORE width to work with
        at every viewport (the full card width, not the card width minus
        whatever the title took), so flex-wrap has strictly more room to
        avoid horizontal overflow than it did when sharing a row with the
        title. The title's own `flex-wrap`/`min-w-0`/`break-words` (on
        its two spans below) are unchanged and still do the same job:
        wrapping a long company or role within the title's own line
        instead of overflowing it.

        `data-testid`s on both halves (`application-row-title`,
        `application-row-actions`) exist so a test can assert the
        STRUCTURAL guarantee directly -- both are plain full-width block
        children of the same `flex-col` container, for a short-title row
        and a long-title row alike -- which is what jsdom can actually
        verify. It cannot verify the pixels line up (ticket 611091f is
        open about jsdom not catching additive-class layout breakage);
        that remains a real-browser claim, not a jsdom one.

        Ticket c811d4a, DECIDED 2026-12-29 (`cf8d191`) as a RESPONSIVE
        split: at >=720px the status badge and tailored-résumé icon sit
        on the TITLE row's own slack (see that row's doc comment just
        below) -- that does not reopen the dependency this ticket removed,
        and the actions cluster is still the sole occupant of its own
        full-width row, still independent of the title, at every width.
        Below 720px the badge and icon are back where `main` always had
        them -- inside the actions cluster, behind `showActionsBadgeBreak`'s
        forced break -- so "buttons-only" and "only the title's own wrap
        point is affected" are both true ONLY at >=720px; see each row's
        own doc comment for the `min-[720px]:` mechanics that make both
        halves hold at once.
      */}
      <div className="flex flex-col gap-2">
        {/*
          Ticket c811d4a, per Nicole's own direction immediately after
          d3adc73 left-justified the buttons: "I think you should write
          [the badge and icon] justify it on the same bar as the title,
          because I don't think the title will run into those." DECIDED
          2026-12-29 (`cf8d191`), after an adversarial review measured the
          unconditional version and an accidental "leave it" answer was
          corrected: this is a RESPONSIVE split, one row only from
          `min-[720px]:` up. Below that, `application-row-title-meta`
          just below is `hidden` and contributes nothing -- the badge and
          icon render a second time, as this ticket found them on `main`,
          inside `application-row-actions` (see that div further down).

          Above 720px this is `justify-between` for real, unlike the
          actions cluster's `justify-start` (a no-op class, per d3adc73's
          review): with slack on this line, the text block and the meta
          cluster really do sit at opposite ends.

          Measured in real Chromium (playwright-core against
          chrome-headless-shell, CSS built from this project's own
          Tailwind config, including `src/index.css`'s tokens -- the
          review's own correction after the implementer's first pass
          omitted the real `Badge`'s status dot and the real buttons'
          `whitespace-nowrap`) against her actual longest `company`+`role`
          in the dev database (CCC Intelligent Solutions / "Senior
          Software Engineer (Python / AI Insurance SaaS)", 78 characters),
          a synthetic worst-plausible title combining the longest
          `company` and longest `role` columns separately on record (101
          characters), and an unbreakable 45-character single token: at
          320, 375, 720 and 1280px, the title wraps onto more lines than
          it would alone, but never overlaps the meta cluster and never
          produces horizontal document overflow. The 720px floor itself
          is measured, not guessed: the review's 560-900px sweep found
          her real 78-character title still gains a line from 580px to
          700px, and the `needs_action` + tailored case (the widest meta
          cluster this row renders) is clean only from 720px up -- a
          stock `sm:`/`md:` breakpoint lands inside that dead zone.
        */}
        <div className="flex items-start justify-between gap-2" data-testid="application-row-title">
          <div
            className="flex min-w-0 flex-wrap items-baseline gap-2"
            data-testid="application-row-title-text"
          >
            <span className="min-w-0 break-words font-medium">{application.company}</span>
            {/*
              Ticket a4a782c: the title can be UNKNOWN, and this says so in
              words rather than rendering an empty span -- a gap here reads as a
              layout bug, and the row would then be identified by company alone
              with no sign the app knows a title is missing. See
              UNKNOWN_ROLE_LABEL for why the copy is two words.
            */}
            <span
              className="min-w-0 break-words text-sm text-muted-foreground"
              data-testid="application-role"
              data-role-unknown={application.role === null ? "true" : undefined}
            >
              {roleLabel(application.role)}
            </span>
          </div>
          {/*
            `hidden min-[720px]:flex`: this is the >=720px copy, invisible
            and non-participating below that -- see the title row's own
            doc comment above for why a responsive pair of copies, not one
            reparented element, is what the two designs' own overflow
            guarantees each depend on.

            `shrink-0`, no `flex-wrap`: this cluster's own width (the
            badge, plus the icon and its gap when a tailored résumé
            exists) is fixed and never shrinks. Combined with `min-w-0` on
            the text block above (which overrides the automatic minimum
            size a flex item would otherwise refuse to shrink below, same
            trick d2449cf/43d44d0 used for the company/role spans), the
            outer row's flexbox math always gives this cluster its full
            intrinsic width first and lets the text block absorb whatever
            is left, wrapping via its own `flex-wrap` rather than pushing
            this cluster off the line or overflowing the document. That is
            what the Chromium measurement above confirmed rather than
            assumed.
          */}
          <div
            className="hidden shrink-0 items-center gap-2 min-[720px]:flex"
            data-testid="application-row-title-meta"
          >
            {/*
              Ticket cardlayout (900a49f/bfd1536) added this control;
              d3adc73 moved it beside the badge instead of sitting alone at
              the card's bottom-left; c811d4a moves the pair of them here,
              onto the title's row (>=720px only -- the NARROW copy, same
              markup apart from sizing and testid, is further down inside
              `application-row-actions`). Still renders nothing while
              `tailoredResume` is null, so a row with no tailored résumé
              keeps its current footprint here apart from the badge's
              position, same as before this ticket. The icon's own markup
              (href, the deliberately absent `download` attribute from
              ticket 8b352c9, the `sr-only` name, the `title`) is
              unchanged -- out of this ticket's scope.
            */}
            {tailoredResume ? (
              <div className="flex" data-testid="tailored-resume-indicator">
                {/* `flex` collapses the block line box, so the icon's
                    centre aligns with the badge's centre -- same reasoning
                    as before this ticket, just against the badge's new
                    position.

                    F2 (adversarial review, `c583131`): this was `h-7 w-7`
                    (28px) against a 24px title line box (`items-start` on
                    the title row above, text-base's default 1.5 line
                    height), so the icon alone made a tailored row's title
                    line 4px taller than a plain row's at the same width --
                    measured as a 4-28px first-button-top spread across
                    statuses, which is exactly e270207's invariant
                    breaking again, now via the title row instead of the
                    actions row. `h-6 w-6` (24px) matches the line box
                    exactly, so `items-start` on the title row has nothing
                    left to misalign. */}
                <a
                  href={tailoredResumeFileUrl(application.id)}
                  className="inline-flex h-6 w-6 items-center justify-center rounded-full text-muted-foreground hover:bg-secondary hover:text-foreground"
                  data-testid="tailored-resume-download-link"
                  title="Download tailored résumé"
                >
                  <svg
                    aria-hidden="true"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    className="h-4 w-4"
                  >
                    <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8Z" />
                    <path d="M14 2v6h6" />
                  </svg>
                  <span className="sr-only">Download tailored résumé</span>
                </a>
              </div>
            ) : null}
            <Badge
              variant={meta?.variant ?? "default"}
              data-testid="status-badge"
              className="shrink-0"
            >
              {label}
            </Badge>
          </div>
        </div>
        <div
          // Ticket cardlayout: left-justified, not right -- Nicole's own
          // words, "Let's left justify the buttons now." Was `justify-end`.
          // `justify-content` only matters when a line has slack (short
          // title, few buttons). Ticket c811d4a moved the badge and icon
          // onto the title row ABOVE 720px only (`cf8d191`'s responsive
          // decision) -- below 720px this cluster still carries its own
          // NARROW copies of the break span, icon and badge, exactly as
          // `main` had them before this ticket (see the trailing
          // `min-[720px]:hidden` elements below), so a buttons-only
          // description of this cluster is only true above the
          // breakpoint.
          //
          // REQUIRED FIX 1 (review `c583131`/opus re-review, F3): below,
          // every child that is ONLY relevant below 720px (the break span,
          // the narrow icon, the narrow badge) already carries its own
          // `min-[720px]:hidden`, so each individually becomes a
          // non-participating, zero-box child at >=720px. That is NOT the
          // same as this CLUSTER being a non-participating flex item of
          // the outer `flex flex-col gap-2` (above) -- a `display:flex`
          // element with zero-box children still has `display:flex` and
          // height 0, so it still counts as a flex item for the PARENT's
          // `gap-2`, and the 8px lands between the title row and whatever
          // follows regardless. Measured on a terminal (no-button) row at
          // 720/768/1024/1280: `actionsH 0  actionsDisplay flex  gapDead
          // 8` -- unchanged from the first review's figure, because the
          // first fix never touched the cluster's OWN participation, only
          // its children's. `showActionsBadgeBreak` is already exactly the
          // disjunction of every button's gate (see its own doc comment
          // above), so when it is false there are no buttons at >=720px
          // either -- the whole cluster is empty there and `min-[720px]:
          // hidden` on the cluster itself removes it from the parent's
          // flex flow entirely, buying back the 8px. Below 720px
          // `showActionsBadgeBreak` is irrelevant to this class (the
          // button-gated conditions below still decide what's visible at
          // that width), so this is inert there -- verified: as-shipped
          // and with-fix both measure 124 at 375px.
          className={cn(
            "flex flex-wrap items-center justify-start gap-2",
            !showActionsBadgeBreak && "min-[720px]:hidden",
          )}
          data-testid="application-row-actions"
        >
          {actionError ? (
            <span className="text-xs text-destructive" data-testid="not-interested-error">
              {actionError}
            </span>
          ) : null}
          {APPLYBOT_UI_ENABLED && applyBotMessage ? (
            <span className="text-xs text-muted-foreground" data-testid="apply-for-me-toast">
              {applyBotMessage}
            </span>
          ) : null}
          {showApplyManually ? (
            // A real `<a>`, not a JS-driven window.open: this is a plain
            // external-URL link, so the anchor itself is both simpler and
            // more correct (middle-click/open-in-new-tab/copy-link all keep
            // working for free) than wiring up a click handler to navigate.
            // target="_blank" + rel="noopener noreferrer" is required, not
            // optional, for a real external link like this -- noopener
            // stops the opened tab from reaching back via window.opener,
            // noreferrer drops the Referer header.
            //
            // Ticket d2449cf: `h-11 sm:h-9` (also on the two Buttons below)
            // bumps this to the 44px touch-target minimum below the `sm`
            // breakpoint (640px) ONLY -- at 1280px `sm:h-9` wins back the
            // exact pre-ticket height, which is the ticket's own "1280
            // unchanged" requirement. Width was already well over 44px on
            // every one of these (shortest measured: ~111px, "Not
            // interested") so only height needed bumping.
            //
            // Ticket 2533436 (Part 1 of "did the user apply through us?")
            // adds the ONE thing this anchor now does beyond navigating:
            // `onClick` fires recordPostingClick and returns immediately,
            // without `preventDefault()`, without awaiting the fetch, and
            // without reading its result -- so the browser's own default
            // action (opening the link) proceeds completely unaffected by
            // whether that POST ever succeeds. This is NOT a redirect: the
            // href is still the real job URL the whole time, which is the
            // ticket's and Nicole's own explicit requirement -- a redirect
            // through apps/api would rewrite this link, break it whenever
            // the API is down, and make "open in a new tab"/"copy link
            // address" behave oddly.
            <Button asChild variant="ghost" size="sm" className="h-11 sm:h-9">
              <a
                href={application.jobUrl ?? undefined}
                target="_blank"
                rel="noopener noreferrer"
                data-testid="apply-manually-button"
                onClick={() => {
                  void recordPostingClick(application.id, "dashboard_row");
                }}
              >
                Open job page
              </a>
            </Button>
          ) : null}
          {APPLYBOT_UI_ENABLED && showApplyForMe ? (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="h-11 sm:h-9"
              data-testid="apply-for-me-button"
              onClick={handleApplyWithApplyBot}
              // Ticket c7b29e1, widened by 3aa8f47: once ApplyBot has
              // THIS application in any state that refuses a second job,
              // disabled -- the courtesy on top of the real guarantee,
              // which stays the database's ON CONFLICT (enqueueApplyJob),
              // not this. A double press is refused there, unchanged;
              // this only stops the button from pretending the action is
              // still available once it has already happened.
              disabled={
                !applicationPreferencesConfigured ||
                isApplyBotSubmitting ||
                applyBotBlockedReason !== null
              }
            >
              {/*
                Ticket 3aa8f47: the reason REPLACES the label rather than
                sitting beside it, so the disabled control says why it is
                disabled -- see applyBotRowBlockedReason's doc comment. It
                wins over `isApplyBotBusy`'s global "Add to ApplyBot queue"
                for the same reason c7b29e1's label did: that one describes
                every OTHER row while the bot is busy, and this one
                describes the specific row the bot already has.
              */}
              {applyBotBlockedReason ??
                (isApplyBotBusy ? "Add to ApplyBot queue" : "Apply with ApplyBot")}
            </Button>
          ) : null}
          {isDismissible ? (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="h-11 sm:h-9"
              data-testid="not-interested-button"
              onClick={handleNotInterested}
              disabled={isSubmitting}
            >
              {isSubmitting ? "Updating..." : "Not interested"}
            </Button>
          ) : null}
          {/*
            Ticket da7ec2e: the entry point into the tailored-resume review
            flow. Shown on every NON-TERMINAL row -- unlike "Apply for
            me"/"Apply manually" this isn't gated on a stored jobUrl,
            because the one real precondition (a saved job description to
            tailor towards) isn't a field this row has; a missing one
            surfaces as the dialog's own 409 "no_posting" error on the
            resume-pick step instead of a hidden/disabled button here.

            Ticket 0483591 added the one gate it IS subject to: hidden
            outright (not disabled -- see TAILORING_INELIGIBLE_STATUSES's
            doc comment for why) on an application in a terminal status,
            where tailoring is preparation for an application that is not
            going to happen.

            Ticket bfd1536: disabled (not hidden) once `tailoredResume` is
            non-null, so the BUTTON itself carries the done-ness instead of
            a separate "Tailored" pill announcing it beside a "Download"
            link -- the mismatch ("one is a status and one is a download",
            her words) that ticket collapsed into the single compact
            control just below. `showTailorResume`'s own gate (terminal
            status -> hidden) still applies on top of this; the two are
            independent.
          */}
          {showTailorResume ? (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="h-11 sm:h-9"
              data-testid="tailor-resume-button"
              onClick={() => onTailorResume(application)}
              disabled={tailoredResume !== null}
            >
              Tailor resume
            </Button>
          ) : null}
          {/*
            Ticket b42b56b: the one new control on this card. Nicole's own
            2026-12-29 decision was that the description itself does not appear
            here -- "the regular apps dont show JDs, so these ones dont need to
            either" -- so the text lives entirely inside the dialog this opens.

            IT CAN SIT BESIDE "Tailor resume" AGAIN (ticket `c0e33b2`,
            2026-12-30). WITHDRAWN, kept visible because it was argued hard
            for: "IT RENDERS IN `Tailor resume`'s SLOT, NEVER BESIDE IT ... the
            two gates are exact complements ... neither ever gets both." That
            held only while this button's gate was `!hasPosting`; on a
            hand-described row both now render, because both actions are really
            available there -- see `showJobDescription`'s own doc comment.

            THE LABEL SAYS WHICH OF THE TWO THIS IS, which is b42b56b's own
            reasoning ("the label can say what pressing it does") minus its
            premise ("it renders in exactly one state"). Two states, two
            labels, rather than telling someone they are ADDING a description
            the row already has. The width varies by row again, which the
            pre-b42b56b neutral label existed to prevent -- but that defence
            was already refuted for `showTailorResume` (which has always
            toggled on `hasPosting`), and the cluster's child count varies by
            row regardless now.

            `h-11 sm:h-9` like every other button here -- ticket d2449cf's
            44px touch target below `sm`, the pre-ticket height at 1280.
          */}
          {showJobDescription ? (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="h-11 sm:h-9"
              data-testid="job-description-button"
              onClick={() => onEditJobDescription(application)}
            >
              {application.hasPosting ? "Edit job description" : "Add job description"}
            </Button>
          ) : null}
          {/*
            Ticket c811d4a, DECIDED 2026-12-29 (`cf8d191`): above 720px
            the status badge and tailored-résumé icon live on the title
            row instead (`application-row-title-meta`, above) -- see that
            row's own doc comments for why and for the real-Chromium
            measurement backing the 720px floor. Above that width this
            cluster's only children are buttons, so e270207's invariant
            ("buttons always start the cluster's first line") holds with
            nothing left to protect them from.

            BELOW 720px, everything from here down is deliberately
            `main`'s own pre-ticket markup, byte-for-byte apart from one
            added `min-[720px]:hidden` per element (and this pair's
            `-narrow` testid suffix, needed only so jsdom -- which never
            evaluates that class -- can address this copy separately from
            the title row's): `showActionsBadgeBreak`'s forced break,
            then the icon, then the badge, same order, same classes, same
            reasoning as e270207/cardlayout/900a49f/bfd1536 originally
            wrote it. At `min-[720px]` and up these three are `display:
            none` -- zero box, zero contribution to this cluster's own
            `gap-2` -- which is also what keeps a terminal, buttonless row
            at that width from the dead space F3 (review `c583131`) found
            in the unconditional version: an all-hidden set of children
            is not a participating flex item, so there is nothing left
            for `gap` to insert space around.
          */}
          {showActionsBadgeBreak ? (
            <span
              aria-hidden="true"
              className="h-0 basis-full min-[720px]:hidden"
              data-testid="actions-badge-break"
            />
          ) : null}
          {tailoredResume ? (
            <div className="flex min-[720px]:hidden" data-testid="tailored-resume-indicator-narrow">
              <a
                href={tailoredResumeFileUrl(application.id)}
                className="inline-flex h-7 w-7 items-center justify-center rounded-full text-muted-foreground hover:bg-secondary hover:text-foreground"
                data-testid="tailored-resume-download-link-narrow"
                title="Download tailored résumé"
              >
                <svg
                  aria-hidden="true"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  className="h-4 w-4"
                >
                  <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8Z" />
                  <path d="M14 2v6h6" />
                </svg>
                <span className="sr-only">Download tailored résumé</span>
              </a>
            </div>
          ) : null}
          <Badge
            variant={meta?.variant ?? "default"}
            data-testid="status-badge-narrow"
            className="shrink-0 min-[720px]:hidden"
          >
            {label}
          </Badge>
        </div>
      </div>
      {/*
        Ticket 6b20ce5, per Nicole's own 2026-12-21 direction: show WHERE
        a row came from, not WHY scoring/tailoring are unavailable for it
        -- "I don't think you need to tell them that there was no job
        posting or that the score couldn't do the thing... as long as it's
        obvious that it came from email". `origin` is PROVENANCE, kept
        deliberately separate from `hasPosting` (the CAPABILITY check
        ResumeScoreBars and showTailorResume below actually use) -- see
        both fields' own doc comments in packages/shared.
        A search-origin row ("app") renders nothing here, same footprint
        as before this ticket.
      */}
      {application.origin === "email" ? (
        <p data-testid="application-provenance" className="mt-1 text-[11px] text-muted-foreground">
          Added from email
        </p>
      ) : null}
      {/*
        Ticket 843d8d9: WHAT APPLYBOT'S LAST RUN DID, on the application it
        belongs to -- the defect this fixes is that a `failed` job's own
        sentence was rendered in no screen at all, so the explanation landed
        on a row nobody could see. Nicole: "it just sorta disappeared."

        WHY HERE, AND NOT A PANEL. Three surfaces were weighed (the ticket
        asks for the argument, not just the rendering):

          - A STRIP OR PANEL of its own is the one she has already ruled
            out, in those words: "whenever a plybot queue is empty, let's
            hide the whole red panel and the text... it's unnecessary
            clutter." A second permanent panel is the same mistake with a
            different heading, and it would also detach the sentence from
            the application it is about -- which is how the sentence got
            lost in the first place.
          - THE "Needs your input" SECTION is for jobs waiting on HER, and
            everything in it is answerable: each card carries questions and
            a resolution. A finished job waiting on nobody has no answer to
            give, so a card there would be an instruction with no action --
            the dead-end shape b3235ef's review caught one layer down.
          - THE ROW ITSELF, here, next to `application-provenance`'s own
            extra line. The application is where the user goes looking; the
            row is already the place this page puts a short fact about
            where something came from; and the notice inherits the row's
            own lifecycle, so it cannot outlive its subject.

        RENDERS NOTHING WHEN THERE IS NOTHING TO SAY -- `lastApplyBotOutcome`
        is null for every row whose last ApplyBot job is absent, queued,
        running, paused, stopped at the submit boundary, cancelled, or
        actually submitted, and applyBotLastRunSentence returns null for
        those. A user who has never touched ApplyBot sees a row of exactly
        the footprint it has today, same posture as the provenance line
        above and ResumeScoreBars below.

        NO DISMISS CONTROL, on purpose. It would need somewhere to store the
        dismissal (a column, a route and a migration, for a notice that is
        two short lines), and the state it would hide already clears itself:
        the server reports the LATEST job only, so re-queuing the
        application -- with the button that is right there, still enabled,
        because these states are terminal -- replaces this with null. A
        dismissal would also be the first thing on this row that writes
        something about a finished job, which is the boundary 8d6db9b asks
        to be left alone.

        AND THAT ARGUMENT IS WHY THIS RIDES `showApplyForMe` -- the very
        boolean that decides whether the re-run button exists -- rather than
        its own copy of APPLY_FOR_ME_STATUSES or no status gate at all.
        Added by this ticket's `fable` review, which found the hole the
        paragraph above had left: "self-clearing needs no dismiss" is only
        true WHERE SOMETHING CAN CLEAR IT. The button renders for
        `backlog`/`needs_action` only, so on a row Nicole moves to
        `applied`, `rejected` or `not_interested` the notice would have
        stood forever with nothing on the row able to retire it -- a lone
        ApplyBot sentence beside a hidden ApplyBot button, which is exactly
        the unattributable shape argued against two paragraphs down for the
        flag-off case. The same objection, arrived at from the other
        direction.

        READ THE COUPLING AS LOAD-BEARING, NOT AS A SHARED SET. The three
        constants above (DISMISSIBLE_STATUSES and its two aliases) are
        separate names for one list precisely so a future ticket can SPLIT
        them. This condition deliberately does NOT add a fourth such alias,
        because the notice does not merely happen to suit the same statuses
        -- it DEPENDS on that button being there. Splitting them would
        strand the notice. The honest way to decouple them later is to give
        the notice its own way out (a dismissal, or a re-run offered from
        the notice itself), and only then a status set of its own.

        WHAT THIS GIVES UP, stated rather than glossed: on a row she has
        moved on from, the explanation is no longer shown. That is the
        right trade -- `DISMISSIBLE_STATUSES`' own comment is that those
        rows "have already moved past that point" -- and the information is
        not destroyed, only unrendered: the job row keeps its `error`, and
        a row returning to `backlog` shows the sentence again.

        GATED ON APPLYBOT_UI_ENABLED like every other ApplyBot surface on
        this page (the queue strip, the needs-input cards, the apply
        button): with the flag off there is no ApplyBot UI for this to
        belong to, and a lone ApplyBot sentence on a row whose ApplyBot
        button is hidden would be unattributable.
      */}
      {APPLYBOT_UI_ENABLED && showApplyForMe && applyBotLastRunText !== null ? (
        <div
          className="mt-1"
          data-testid="applybot-last-run"
          data-kind={application.lastApplyBotOutcome?.kind}
        >
          <p className="text-[11px] font-medium text-muted-foreground">
            {APPLYBOT_LAST_RUN_HEADING}
          </p>
          {/*
            `text-foreground`, not `text-destructive`: this is a report, and
            the same element renders a `succeeded` job's sentence, which is
            not an error at all. Colouring the whole notice red would make
            the calmer of the two cases shout, and Nicole's objection to the
            red panel was about exactly that kind of alarm for something
            that does not need it. The heading above carries the
            attribution; the sentence carries the news.
          */}
          <p className="text-xs text-foreground" data-testid="applybot-last-run-sentence">
            {applyBotLastRunText}
          </p>
        </div>
      ) : null}
      {/*
        Ticket 5326e01 (epic 2876bb5, child F): one bar per checked resume
        replaces the single match-score badge/rationale pill that used to
        sit in the button row above. ResumeScoreBars renders nothing at
        all for an application with no checked resumes, so a row with none
        keeps exactly the single-child footprint it always had. Ticket
        6b20ce5: it ALSO renders nothing for an application with no
        posting snapshot -- see that component's own doc comment.
      */}
      <ResumeScoreBars
        resumeScores={application.resumeScores}
        bestMatchScore={application.bestMatchScore}
        hasPosting={application.hasPosting}
      />
    </motion.div>
  );
}

/**
 * Nudges a user who already has at least one application, but has never
 * saved application preferences, toward /application-preferences (ticket
 * f92db7c's page) -- the data an eventual "apply for me" assistant
 * (epic c02e645) would need. See DashboardPage's render condition just
 * above for why this never appears alongside, or instead of, EmptyState:
 * the two are deliberately separate nudges for two separate states.
 *
 * The main CTA's wording ("Application preferences", ticket df4a5db)
 * deliberately matches the persistent header link's exact text (ticket
 * ba1f32c, data-testid="application-preferences-link", same page) rather
 * than its own separate phrasing ("Configure preferences" before this
 * ticket) -- both point at the same destination, so they should read as
 * the one named thing, not two.
 *
 * `onDismiss` (ticket df4a5db) is the "No thanks" button: a second,
 * visually secondary action (`variant="ghost"`, versus the main CTA's
 * `variant="outline"`) that permanently suppresses this nudge for the
 * signed-in user. This component itself holds no persistence logic --
 * DashboardPage's handleDismissApplicationPreferencesNudge owns hiding the
 * card and persisting the dismissal; this just reports the click.
 */
function ApplicationPreferencesNudge({ onDismiss }: { onDismiss: () => void }) {
  return (
    <Card data-testid="application-preferences-nudge" className="mb-4">
      <CardContent className="flex flex-col items-start justify-between gap-3 py-4 sm:flex-row sm:items-center">
        <CardDescription className="text-base text-foreground">
          Want me to apply for you? Configure your ApplyBot preferences.
        </CardDescription>
        <div className="flex shrink-0 items-center gap-2">
          <Button
            type="button"
            size="sm"
            variant="ghost"
            data-testid="application-preferences-nudge-dismiss"
            onClick={onDismiss}
          >
            No thanks
          </Button>
          <Button asChild size="sm" variant="outline">
            <Link to="/application-preferences" data-testid="application-preferences-nudge-cta">
              ApplyBot preferences
            </Link>
          </Button>
        </div>
      </CardContent>
    </Card>
  );
}

/**
 * A user with no jobs to apply for yet. Matches the splash page's voice
 * (warm, first-person, no corporate "No data available") rather than a
 * blank page or a generic placeholder.
 *
 * Also carries the CTA into /preferences (ticket 6fd665c) -- exactly the
 * reachable, non-gating link the ticket asks for: a user who hasn't
 * configured what they're looking for is the one who most needs pointing
 * there, and this empty state is already the place that greets them.
 * Deliberately NOT a forced redirect to /preferences before this page
 * renders -- the ticket's own guidance prefers the simpler linked-page
 * approach unless a full gate were nearly free, and it isn't (it would
 * mean a new "has this user ever saved preferences" check on every
 * dashboard load, for a UX call the ticket explicitly leaves optional).
 *
 * Ticket 8ebc1ad: that CTA is wrong for a user who has ALREADY saved
 * search preferences (configured -- just hasn't run a search yet, or ran
 * one that found nothing) -- it told them to do something they'd already
 * done. `searchPreferencesConfigured === true` swaps the copy to point at
 * "Run search now" instead (the real button lives in the header above,
 * which this same ticket makes visible exactly when this condition holds
 * -- no need to duplicate it here).
 *
 * This is a genuine THREE-way branch, not `true` vs "everything else"
 * (opus review, 8ebc1ad): `null` ("GET /preferences hasn't answered yet")
 * renders NEITHER CTA, only the neutral title -- not the "Tell me what
 * you're looking for" copy. GET /applications and GET /preferences fetch
 * in parallel, and only /applications' result gates this page's loading
 * spinner, so a configured user with zero applications can easily render
 * EmptyState before /preferences has answered. Falling back to the
 * "configure preferences" CTA for that `null` window would flash exactly
 * the wrong CTA at exactly the user this ticket exists to fix -- a
 * smaller-scale repeat of the live bug Nicole hit, and the same class of
 * bug ticket df4a5db just fixed for the nudge-dismissed flag. Only a
 * CONFIRMED `=== false` shows the "Tell me what you're looking for" CTA.
 */
function EmptyState({
  searchPreferencesConfigured,
}: {
  searchPreferencesConfigured: boolean | null;
}) {
  return (
    <motion.div initial={{ opacity: 0 }} animate={{ opacity: 1 }} transition={{ duration: 0.4 }}>
      <Card data-testid="dashboard-empty-state">
        <CardContent className="flex flex-col items-center gap-3 py-16 text-center">
          <CardTitle className="text-xl">Nothing to show yet</CardTitle>
          {searchPreferencesConfigured === true && (
            <CardDescription className="max-w-sm text-base">
              No jobs to apply for yet -- try running a search.
            </CardDescription>
          )}
          {searchPreferencesConfigured === false && (
            <>
              <CardDescription className="max-w-sm text-base">
                Once you start applying, I'll pick up status updates from your inbox and they'll
                show up here automatically.
              </CardDescription>
              <Button asChild data-testid="preferences-cta">
                <Link to="/preferences">Tell me what you're looking for</Link>
              </Button>
            </>
          )}
          {/*
            searchPreferencesConfigured === null: GET /preferences hasn't
            answered yet. Deliberately title-only -- no description, no CTA
            of either kind -- rather than guessing at either "confirmed
            unconfigured" or "confirmed configured" copy for an answer that
            isn't known yet (see this component's doc comment).
          */}
        </CardContent>
      </Card>
    </motion.div>
  );
}
