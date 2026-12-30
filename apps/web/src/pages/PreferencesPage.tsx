import type { DataSourceId, ResumeSummaryResponse } from "@friendly-job-finder/shared";
import {
  DATA_SOURCE_IDS,
  MAX_SELECTED_RESUMES_FOR_SCORING,
  RESUME_FORMAT_HINT,
} from "@friendly-job-finder/shared";
import { type ChangeEvent, type KeyboardEvent, useEffect, useRef, useState } from "react";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import {
  addResume,
  getPreferences,
  getSession,
  getSuggestedTitles,
  listResumes,
  renameResume,
  savePreferences,
  saveSelectedResumesForScoring,
} from "@/lib/api";
import type { NewlyAddedTitle, PreferencesDraft } from "@/lib/prefsDraft";
import { clearPrefsDraft, loadPrefsDraft, savePrefsDraft } from "@/lib/prefsDraft";
import { Link, navigate } from "@/lib/router";

type LoadState = "loading" | "redirecting" | "error" | "ready";

/**
 * How long to wait before each re-fetch of title suggestions while the
 * server says analysis is still pending (see the suggestions effect in
 * PreferencesPage). Tightened by ticket 4c74773: Nicole's own dogfooding
 * session measured the underlying Claude call at 8,163ms and 13,259ms,
 * both landing in what was the coarsest part of the old backoff
 * ([1000,2000,3000,5000,5000,8000,8000,10000], cumulative 1/3/6/11/16/
 * 24/32/42s) -- her 13.3s analysis was not picked up by the 11s poll and
 * sat finished-but-unshown until the 16s poll, ~3s of dead time. The
 * endpoint itself is 6ms median / 139ms max, so polling costs nothing;
 * only the user-visible delay matters. Now: a quick first check, then a
 * steady ~2s cadence (cumulative 1/3/5/7/9/11/13/15/17/19/21/23/25/27/
 * 29/31/33/35/37/39/41s) -- same ~42s-ish ceiling as before, then gives
 * up and leaves the chips blank. One Claude call over a resume normally
 * finishes well inside this, and the title field is the last thing on
 * the form, so the user is usually still filling in the rest anyway.
 * Also gates PreferencesPage's "Save search preferences" button (see
 * `suggestionsLoading` below) -- the same ~2s cadence bounds how long
 * that button can stay disabled, not just how long the chips look empty.
 * Exported for tests.
 */
export const SUGGESTION_RETRY_DELAYS_MS: readonly number[] = [
  1000, 2000, 2000, 2000, 2000, 2000, 2000, 2000, 2000, 2000, 2000, 2000, 2000, 2000, 2000, 2000,
  2000, 2000, 2000, 2000, 2000,
];
type SaveState = "idle" | "saving" | "error";

/**
 * Resume management (ticket 7dff538, epic 2876bb5 child E). Separate
 * load/save state from the rest of this page's `loadState`/`saveState`:
 * resumes are a different resource (apps/api/src/resumes/routes.ts), not
 * part of SearchPreferencesResponse, and each checkbox/rename below saves
 * itself immediately rather than waiting for the page's own "Save search
 * preferences" button -- that button only ever calls savePreferences
 * (titles/cities/remote/salary/sources), and must keep doing exactly
 * that; folding resume selection into it would mean an unrelated edit
 * (e.g. typing a city) could never accidentally touch resume selection,
 * but it would ALSO mean checking a resume box silently does nothing
 * until the user happens to click a button whose label never mentions
 * resumes at all.
 */
type ResumeLoadState = "loading" | "error" | "ready";

/**
 * Mirrors apps/api/src/resumes/name.ts's MAX_RESUME_NAME_LENGTH (review
 * fix F3: client-side `maxLength` on both name inputs, so a name this
 * long gets a chance to be shortened before ever reaching the server).
 * Not imported from @friendly-job-finder/shared like
 * MAX_SELECTED_RESUMES_FOR_SCORING above -- name.ts is a purely
 * server-side validation module with no web caller otherwise, and F2's
 * cost-control argument for that constant doesn't apply here: a stale
 * duplicate of this one just means a name gets typed, submitted, and
 * rejected with the server's own precise message (which this same
 * review fix now surfaces instead of swallowing), never a silent cost or
 * a wrongly-blocked action.
 */
const MAX_RESUME_NAME_LENGTH = 200;

// MAX_SELECTED_RESUMES_FOR_SCORING (epic 2876bb5 decision 1) is imported
// from @friendly-job-finder/shared above, not duplicated here (review fix
// F2): this is the SCORING COST-CONTROL number, so a server/client drift
// would be worse than the *Response type drift the epic's own
// REQUIREMENT FOR CHILDREN B AND E comment warned about -- raising the
// server cap without this UI noticing would silently leave users unable
// to select resumes the server would actually accept, and lowering it
// would let this UI's cap-check pass locally right up until the server
// rejects it. apps/api/src/resumes/config.ts re-exports the same shared
// constant rather than declaring its own.

/**
 * sessionStorage key PreferencesPage sets right before its post-save
 * navigate() to "/dashboard", exactly when this save was the user's
 * FIRST-EVER one (ticket 772ab97) -- read-and-cleared once by
 * DashboardPage on mount to drive a one-time, non-looping highlight on
 * "Run search now". Not router state: router.tsx is deliberately ~20
 * lines with no state-passing mechanism (see its own module comment), and
 * building one for a single one-shot flag isn't worth it -- Nicole's own
 * explicit "don't spend a ton of time perfecting this" on this ticket.
 * sessionStorage also means a page refresh, a bookmark, or a second tab
 * never resurrects the flag: it's consumed (removed) the moment
 * DashboardPage reads it.
 */
export const FIRST_SEARCH_PREFS_SAVE_FLAG = "friendly-job-finder:first-search-prefs-save";

/**
 * Display labels for the known adapter ids. Names only -- no adapter
 * code lives in this app yet (ticket 6fd665c); this is just the
 * human-readable label for each checkbox.
 *
 * Exported (ticket 8d8d3d1's review fixes) so DashboardPage's "Run search
 * now" status area can show the same human-readable names for failed
 * sources instead of raw ids like "smartrecruiters" -- one label map, not
 * two copies to keep in sync.
 *
 * `himalayas` (ticket 865a655) is just a checkbox label here, same as
 * every other id -- NOT the on-screen credit Himalayas' own terms require
 * next to a displayed posting (see apps/api/src/sources/himalayas.ts's
 * "ATTRIBUTION IS STILL OWED" note and NormalizedJob.requiredAttribution).
 * This label map is required to exist for every `DataSourceId` purely to
 * keep this Record exhaustive; it is not, by itself, that attribution.
 */
export const DATA_SOURCE_LABELS: Record<DataSourceId, string> = {
  greenhouse: "Greenhouse",
  lever: "Lever",
  ashby: "Ashby",
  smartrecruiters: "SmartRecruiters",
  rippling: "Rippling",
  recruitee: "Recruitee",
  workable: "Workable",
  usajobs: "USAJOBS",
  himalayas: "Himalayas",
};

/**
 * Mirrors apps/api/src/preferences/routes.ts's own MAX_ANNUAL_SALARY_USD
 * (review fix 3 on ticket 575d166: the first version of this input
 * validated shape -- digits only -- but not range, so a value the
 * server would 400 on got all the way to a PUT with no client-side
 * error, and since PUT /preferences is whole-document, that 400 blocked
 * saving every OTHER field too). Duplicated, not imported: apps/web has
 * no dependency on apps/api, and this ticket is scoped to apps/web only
 * (see its own Notes on not touching apps/api/packages/shared) -- a
 * drift here is a stale client-side error threshold, never a
 * correctness bug, since apps/api's own check is what actually
 * enforces this.
 */
const MAX_ANNUAL_SALARY_USD = 10_000_000;

/**
 * Minimum-salary input (ticket 575d166). Accepts the way people actually
 * write a salary -- "$120,000", "120,000", "120 000" -- not just bare
 * digits. The field used to be `type="number"`, which made the BROWSER
 * sanitize any of those down to the empty string before this code ever
 * saw it, and the old handler treated empty as "no minimum" (null) --
 * silently clearing a filter the user believed they'd set, with no error
 * shown. This strips exactly the characters someone legitimately types
 * ($, commas, whitespace -- `\s` alone already covers both regular and
 * non-breaking spaces, so no literal NBSP byte belongs in this pattern)
 * and then validates what's left, so genuinely bad input is rejected
 * VISIBLY instead of disappearing into null.
 *
 * Review fix 1 on this ticket: a decimal point is REJECTED OUTRIGHT, not
 * just "no more than one". apps/api requires an integer
 * (Number.isInteger), so there is no legitimate decimal input at all --
 * "120.000" is someone's European thousands separator, and parsing it
 * as a decimal point silently turns a $120,000 floor into a $120 one
 * (no filter at all), with the only feedback being the field quietly
 * rewriting itself on blur, gone the moment Save redirects. Treating
 * any "." as an error instead catches that, the plain fractional-cents
 * case ("120000.50"), and keeps the error copy below actually true.
 */
function parseSalaryInput(raw: string): { value: number | null; error: string | null } {
  if (raw.trim() === "") {
    return { value: null, error: null };
  }
  const stripped = raw.replace(/[$,\s]/g, "");
  if (stripped.includes(".")) {
    return {
      value: null,
      error:
        "Enter a whole dollar amount with no decimal point, like 120000 or $120,000 -- the server only stores whole dollars.",
    };
  }
  if (!/^\d+$/.test(stripped)) {
    return {
      value: null,
      error: "Enter a whole dollar amount, like 120000 or $120,000 -- no letters or minus signs.",
    };
  }
  const parsed = Number(stripped);
  if (!Number.isFinite(parsed) || !Number.isInteger(parsed)) {
    return { value: null, error: "Enter a whole dollar amount, like 120000 or $120,000." };
  }
  if (parsed > MAX_ANNUAL_SALARY_USD) {
    return {
      value: null,
      error: `Enter an amount of ${MAX_ANNUAL_SALARY_USD.toLocaleString("en-US")} or less.`,
    };
  }
  return { value: parsed, error: null };
}

/**
 * Formats a parsed minimum-salary value for display once the field is
 * valid (ticket 575d166's "nice to have": show what was understood, e.g.
 * "120,000", once the field loses focus or on initial load of a
 * previously-saved value). `null` displays as an empty field, same as the
 * unset state.
 */
function formatSalaryForDisplay(value: number | null): string {
  return value === null ? "" : value.toLocaleString("en-US");
}

/**
 * Onboarding step 3: what to search for. Pure preference capture (ticket
 * 6fd665c) -- saving here does not run any search, fetch any job, or talk
 * to any adapter. Salary was in the ticket's original scope but removed by
 * a follow-up comment before this was built (git-bug 6fd665c) -- deferred
 * to its own future ticket, epic 550f649, whose third child (ticket
 * addb227) adds the minimum-salary input below. Still no actual filtering
 * logic on this page or anywhere in apps/web -- that's epic 550f649's
 * second child, backend-only.
 *
 * Auth gate: same pattern as DashboardPage -- there is no separate "am I
 * signed in" check. GET /preferences' own 401 is what redirects; see
 * DashboardPage.tsx's module comment for the full reasoning (requireSession
 * answers 401 uniformly for missing/malformed/unknown/expired sessions).
 *
 * Reachable as a linked page (apps/web/src/App.tsx registers "/preferences"),
 * not a forced redirect-before-dashboard gate -- the ticket's own guidance
 * explicitly prefers the simpler linked-page approach, and DashboardPage's
 * empty state links here for a user who hasn't configured anything yet.
 *
 * Back-navigation: a "Back to dashboard" link, in the same place and style
 * as SettingsPage's own "Back to dashboard" link (ticket 3e9fd91). Ticket
 * e4a0d35 briefly made this a "Back to settings" link, reached via
 * Settings' "Search preferences" card -- ticket 97bde9a reverses that:
 * Settings and Preferences are peer, equal, top-level links from the
 * dashboard now (see DashboardPage.tsx), not nested, and this page is
 * reached directly from the dashboard header, SplashPage's
 * first-time-signin redirect, and DashboardPage's empty-state CTA, never
 * exclusively through Settings -- so the dashboard is the one exit that
 * always makes sense here.
 *
 * Save-then-redirect (ticket 95b350a): EVERY successful save -- first-time
 * or returning user, it makes no difference -- redirects straight to the
 * dashboard instead of leaving the user on this page. Ticket 910924a
 * originally special-cased this to first-time saves only (tracked via an
 * `isFirstTimeRef`/GET `configured` flag, now removed) and left a
 * returning user on a quiet "Saved." message; Nicole reversed that
 * decision once all preferences settled onto this one page, reasoning
 * there's no reason left to treat the two cases differently. A FAILED save
 * never redirects, regardless of which kind of user hit Save.
 *
 * `configured` (above) still distinguishes first-time from returning saves
 * for ONE unrelated reason (ticket 772ab97): signaling DashboardPage to
 * show a one-time highlight on "Run search now" via
 * FIRST_SEARCH_PREFS_SAVE_FLAG in sessionStorage. This is NOT a revival of
 * 910924a's removed isFirstTimeRef -- it never affects where or whether
 * this redirects, only a cosmetic flag read once on the other end.
 */
export default function PreferencesPage() {
  const [loadState, setLoadState] = useState<LoadState>("loading");
  const [saveState, setSaveState] = useState<SaveState>("idle");

  const [titleInclude, setTitleInclude] = useState<string[]>([]);
  const [nearLocations, setNearLocations] = useState<string[]>([]);
  const [remoteOk, setRemoteOk] = useState(false);
  const [dataSources, setDataSources] = useState<DataSourceId[]>([]);
  // Opt-in "include nearby cities" (ticket eb99ac9, epic d62da24).
  // UNCHECKED by default for a user who's never set it -- see
  // DEFAULT_PREFERENCES in apps/api/src/preferences/routes.ts, which this
  // mirrors.
  const [expandNearbyCities, setExpandNearbyCities] = useState(false);
  // Reasons one or more nearLocations entries could not expand, from GET/PUT
  // /preferences' nearbyCityWarnings (epic d62da24's "NEVER SILENT"
  // requirement). Server-computed, not derived locally -- this only ever
  // reflects the last load or save round-trip, not live typing, since the
  // matching engine that produces it runs on the server
  // (apps/api/src/search/nearbyCities.ts).
  const [nearbyCityWarnings, setNearbyCityWarnings] = useState<string[]>([]);
  // Minimum-salary threshold, whole US dollars/year, or `null` for "no
  // minimum set" (ticket addb227, epic 550f649's child 3). `null` is the
  // normal state for most users -- same "absence means no restriction"
  // posture as nearLocations being empty. CRITICAL: handleSave below must
  // send this on EVERY save, not just one triggered by editing this field
  // -- PUT /preferences replaces the whole row, so omitting it on an
  // unrelated save (e.g. editing cities) would silently clear a saved
  // minimum back to null.
  const [minAnnualSalaryUsd, setMinAnnualSalaryUsd] = useState<number | null>(null);
  // Raw text shown in the minimum-salary input (ticket 575d166). Kept
  // separate from minAnnualSalaryUsd above: the field is `type="text"` now
  // (see that field's own comment for why), so it must be able to display
  // exactly what the user typed -- including input that doesn't parse --
  // while minAnnualSalaryUsd only ever holds the last successfully-parsed
  // value, which is what actually gets sent to the server.
  const [minAnnualSalaryDraft, setMinAnnualSalaryDraft] = useState("");
  // Visible validation message for the minimum-salary input, or null when
  // the current draft is valid (empty counts as valid -- "no minimum").
  // Ticket 575d166: bad input (letters, a minus sign, multiple decimal
  // points) must be rejected visibly, never silently turned into null.
  const [minAnnualSalaryError, setMinAnnualSalaryError] = useState<string | null>(null);

  // Resume selection/management (ticket 7dff538). See ResumeLoadState's
  // comment above for why this is tracked separately from the rest of
  // this page's load/save state.
  const [resumeLoadState, setResumeLoadState] = useState<ResumeLoadState>("loading");
  const [resumes, setResumes] = useState<ResumeSummaryResponse[]>([]);
  // Non-null only while a PUT /resumes/selected-for-scoring is in flight or
  // has just failed -- distinct from resumeLoadState, which only covers
  // the initial GET /resumes.
  const [resumeSelectionError, setResumeSelectionError] = useState<string | null>(null);
  const [resumeSelectionSaving, setResumeSelectionSaving] = useState(false);
  // Which resume (by id), if any, currently has its rename input open.
  const [renamingResumeId, setRenamingResumeId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState("");
  const [renameSaving, setRenameSaving] = useState(false);
  const [renameError, setRenameError] = useState<string | null>(null);
  // "Add a resume" form state. Name defaults to the next number (epic
  // 2876bb5 decision 2's revision -- "Resume 1", "Resume 2", ... with no
  // filename inference) once resumes have loaded; see the effect below.
  // The user can edit or clear it, but clearing it disables the submit
  // button -- the empty-name block this ticket requires happens in the
  // UI, before any request, not just as a server-side rejection.
  const [addResumeName, setAddResumeName] = useState("");
  const [addResumeFile, setAddResumeFile] = useState<File | null>(null);
  const [addResumeSaving, setAddResumeSaving] = useState(false);
  const [addResumeError, setAddResumeError] = useState<string | null>(null);
  const addResumeFileInputRef = useRef<HTMLInputElement | null>(null);
  // The default-name effect below must only ever set an initial value,
  // never stomp on whatever the user is actively typing -- it runs once,
  // the first time resumes finish loading.
  const addResumeNameDefaultedRef = useRef(false);

  // Resume-based title suggestions (ticket c025609). `null` while the
  // fetch is in flight; `[]` for "nothing to suggest", including every
  // failure -- a failed suggestion fetch is never an error state, the
  // chips just start blank, exactly as before suggestions existed.
  const [suggestedTitles, setSuggestedTitles] = useState<string[] | null>(null);
  // Whether the suggestions were actually put into the chip field.
  const [prefilled, setPrefilled] = useState(false);
  // Set the moment the user starts typing a title, or adds or removes a
  // title chip themselves. Once they have, suggestions arriving later must
  // not touch the field, and re-fetching stops. State (for rendering) plus
  // a ref mirror (for the async re-fetch loop below, which outlives
  // renders).
  const [titlesTouched, setTitlesTouched] = useState(false);
  const titlesTouchedRef = useRef(false);
  // Whether the user emptied a PREVIOUSLY NON-EMPTY titleInclude on
  // purpose (ticket d1cf7b0) -- distinct from titlesTouched above, which
  // also goes true on a single keystroke that's never committed into a
  // chip. titlesTouched keeps doing its existing job below (the Save
  // gate, suggestionsLoading); this ref is what the pre-fill decision
  // (the suggestions retry loop's `prefillStillPossible`, and the
  // pre-fill effect's own guard) reads instead, so an uncommitted
  // keystroke can no longer permanently suppress a resume's suggestions
  // the way it could before this ticket. Ref only (no state mirror,
  // unlike titlesTouched): nothing here needs it to trigger a render of
  // its own, every reader is either an async loop (needs the ref anyway)
  // or already re-runs because titleInclude -- always changed in the same
  // call that sets this -- is already its dependency. See prefsDraft.ts's
  // PreferencesDraft.titlesEmptiedByUser for the full distinction and how
  // an old draft that predates this field restores it.
  const titlesEmptiedByUserRef = useRef(false);
  // Latest titleInclude, for the same async loop: once saved titles have
  // loaded (non-empty), there is nothing to pre-fill, so stop re-fetching.
  const titleIncludeRef = useRef<string[]>([]);
  // The pre-fill decision is made exactly once per ANALYSIS, not once per
  // page visit as it was before ticket 5d018d4: handleAddResume resets
  // this when a resume added ON this page starts a new analysis, because
  // the decision made for the previous one ("nothing came back", or
  // "nothing to fill -- the field is already populated") says nothing
  // about the titles the new analysis is about to produce. Everything the
  // pre-fill effect itself guards on (an empty, untouched field) is
  // unchanged, so resetting this re-opens the SAME decision, it does not
  // grant a new power to overwrite anything.
  const prefillDecidedRef = useRef(false);
  // Bumped by handleAddResume for each resume added ON this page whose
  // upload actually succeeded (ticket 5d018d4). Two jobs, both of which
  // that bug needed:
  //
  //  1. RE-ARMS the suggestions effect below. That effect is keyed on
  //     [loadState, configured] alone, so before this it ran once per
  //     visit: a resume added here started a server-side analysis that
  //     NOTHING was polling for, once the mount-time retry loop had
  //     already ended. Adding this to its dependency array makes React
  //     tear the old loop down (its cleanup cancels it and clears both of
  //     its timers) and start exactly one new one -- which is also what
  //     makes "a second resume added while a loop is still running"
  //     supersede cleanly instead of racing a second loop alongside it.
  //
  //  2. Tells `suggestionsLoading` below that an analysis is genuinely in
  //     flight even though `titleInclude` is already populated. See that
  //     flag's own comment: before this, the gate was structurally dead
  //     from the first resume onward.
  //
  // A plain monotonic counter, not a boolean: each added resume must
  // produce a DISTINCT value, or two adds in one visit would not re-arm
  // the effect the second time.
  const [resumeAnalysisNonce, setResumeAnalysisNonce] = useState(0);
  // The resume name to attribute the NEXT later-resume merge to (ticket
  // b5ab1b8), set by handleAddResume right alongside the nonce bump that
  // re-arms the effect above. A ref, not state: it only needs to be read
  // once, synchronously, by the pre-fill effect's merge branch when that
  // analysis finally resolves, and nothing here needs it to trigger a
  // render on its own -- resumeAnalysisNonce already does that.
  const pendingAddedResumeNameRef = useRef<string | null>(null);
  // The last answer `suggestedTitles` held BEFORE handleAddResume reset it
  // to `null` to re-arm the loop for a newly added resume -- i.e. the
  // union this visit already knew about, prior to the resume that is
  // about to produce the next one. The pre-fill effect's merge branch
  // diffs the NEW answer against this to find "titles new since the last
  // answer", which is what ticket b5ab1b8's attribution is built on (the
  // PM's preferred, no-API-change option (a): GET /preferences/suggested-
  // titles answers with the union, never which resume contributed what,
  // so the only resume-specific fact available here is "what changed
  // between the answer before this add and the answer after it").
  // Diffing against the CURRENT titleInclude instead (simpler, no ref
  // needed) was considered and rejected: titleInclude can lose a title
  // the user removed this very visit without yet saving (not a formal
  // f1e686b/43b1ee8 dismissal, since nothing has been saved), and diffing
  // against it would read that removal as "missing, therefore new" on the
  // very next merge and silently re-add it. Diffing against the previous
  // ANSWER never does that: a title already present in the previous
  // answer is never "new" again just because the user removed its chip.
  // Starts at `[]`, matching "no previous answer" for the very first
  // resume added on this page -- see handleAddResume's own comment for
  // when this is (and, deliberately, is not) updated.
  const previousSuggestedTitlesRef = useRef<string[]>([]);
  // Which of titleInclude's chips are marked "just added from a later
  // resume" (ticket b5ab1b8), and which resume each came from. See
  // prefsDraft.ts's NewlyAddedTitle for why this is an array of
  // {title, fromResumeName} rather than a Set of titles alone, and
  // PreferencesDraft's own field comment for the pruning invariant
  // handleTitleChange and discardDraft both maintain.
  const [newlyAddedTitles, setNewlyAddedTitles] = useState<NewlyAddedTitle[]>([]);
  // Whether the signed-in user has ANY saved preferences row, read once
  // from GET /preferences' `configured` field (ticket f1e686b). True means
  // the user has saved before -- even with an empty titleInclude, which
  // means they deliberately cleared it (design ticket 56050f5) -- so
  // suggestions must never be fetched or pre-filled again this visit.
  // Distinct from ticket 910924a's old save-redirect `configured` flag
  // (removed by 95b350a): this is a different consumer of the same name
  // and the same underlying "saved row exists" signal.
  const [configured, setConfigured] = useState(false);

  // Unsaved-draft persistence (ticket bcbb1ee). `userId` is resolved
  // alongside GET /preferences in the load effect below, purely to KEY
  // the localStorage draft per signed-in user -- see prefsDraft.ts's
  // module comment for why that's a privacy requirement, not a nicety.
  // `null` covers both "not yet known" and "couldn't be determined" --
  // every draft feature below (restore, auto-persist, clear-on-save,
  // clear-on-sign-out) is simply disabled while this is null, which is
  // the SAFE failure mode: guessing a user id wrong risks showing one
  // user another's draft, skipping the feature for one visit doesn't.
  const [userId, setUserId] = useState<string | null>(null);
  // True only once an actual stored draft was found and applied for this
  // user this visit -- see the load effect below. Drives the "Restored
  // your unsaved changes" banner; never set merely because a draft
  // COULD have existed, so a user who never had one sees nothing new.
  const [draftRestored, setDraftRestored] = useState(false);
  // The server-derived snapshot (GET /preferences, before any draft
  // overlay is applied), captured once in the load effect so
  // "Discard" (next to the restored-draft banner) can revert to it
  // without a second network round trip.
  const serverSnapshotRef = useRef<PreferencesDraft | null>(null);
  // Guards the auto-persist effect below against writing a no-op draft
  // (one identical to whatever was just loaded) the moment the page
  // becomes ready -- see that effect's own comment for the full
  // reasoning. Also reset to false by discardDraft, for the same reason:
  // the fields it resets are a SYNC to server state, not a new edit.
  const persistArmedRef = useRef(false);

  useEffect(() => {
    titleIncludeRef.current = titleInclude;
  }, [titleInclude]);

  useEffect(() => {
    let cancelled = false;

    async function load() {
      try {
        // Fetched TOGETHER with GET /preferences, not after it -- see the
        // draft-restore block below for why a user id that resolved a
        // render or two late would break the precedence this ticket cares
        // about.
        const [result, sessionResult] = await Promise.all([getPreferences(), getSession()]);
        if (cancelled) return;

        if (!result.ok) {
          if (result.status === 401) {
            // Replace, not push -- same reasoning as DashboardPage's own
            // 401 redirect (router.tsx's module comment): an unasked-for
            // redirect should not leave "/preferences" as a Back-able
            // history entry.
            //
            // No known user id to clear a draft for at this point -- this
            // is the FIRST load of the visit, so `userId` state has never
            // been set yet. That's fine: the per-user key (prefsDraft.ts)
            // is what actually prevents one user from ever being shown
            // another's draft, not this clear -- see this component's
            // `userId` state comment above.
            setLoadState("redirecting");
            navigate("/", { replace: true });
            return;
          }
          setLoadState("error");
          return;
        }

        setTitleInclude(result.data.titleInclude);
        setNearLocations(result.data.nearLocations);
        setRemoteOk(result.data.remoteOk);
        setDataSources(result.data.dataSources);
        // `?? false` / `?? []`: result.data is only `as`-cast to
        // SearchPreferencesResponse at the fetch boundary (apps/web/src/lib/
        // api.ts), never actually validated against it -- a real server (or
        // a test mock) answering with an older/short response shape must
        // not crash the page here. See nearbyCityWarnings.length below,
        // which is exactly what an undefined value crashed on before this
        // guard existed.
        setExpandNearbyCities(result.data.expandNearbyCities ?? false);
        setNearbyCityWarnings(result.data.nearbyCityWarnings ?? []);
        setMinAnnualSalaryUsd(result.data.minAnnualSalaryUsd ?? null);
        setMinAnnualSalaryDraft(formatSalaryForDisplay(result.data.minAnnualSalaryUsd ?? null));
        setMinAnnualSalaryError(null);
        setConfigured(result.data.configured);

        // Resolves the signed-in user id, purely to KEY the draft below
        // (see this component's `userId` state comment above). Same
        // never-validated posture as result.data throughout this effect:
        // a failed session fetch, or a 200 body missing `user.id` (an
        // older/mocked response shape), just leaves `currentUserId` null,
        // which disables every draft feature for this visit -- the safe
        // failure mode.
        // Review fix 2 on ticket bcbb1ee: `=== ""` is excluded, not just
        // `typeof ... === "string"`. An empty string passes the typeof
        // check and produces an unscoped draftKey (prefsDraft.ts's
        // DRAFT_KEY_PREFIX with nothing appended), which is exactly the
        // ambient, unkeyed write that module's own comment claims cannot
        // happen through this component -- confirmed empirically to
        // produce a literal "friendly-job-finder:prefs-draft:" key in
        // localStorage. Real Postgres-issued session user ids are never
        // empty, so this is latent today, but treating "" the same as
        // "not a string" (both become null, the same safe disabled state
        // every other malformed-session case already falls back to) is
        // what makes that module comment actually true rather than true
        // only by accident of what the server happens to send.
        const currentUserId =
          sessionResult.ok &&
          typeof sessionResult.data?.user?.id === "string" &&
          sessionResult.data.user.id !== ""
            ? sessionResult.data.user.id
            : null;
        setUserId(currentUserId);

        // The server snapshot, captured BEFORE any draft overlay below --
        // this is what "Discard" (next to the restored-draft banner)
        // reverts to, without a second network round trip.
        const serverSnapshot: PreferencesDraft = {
          titleInclude: result.data.titleInclude,
          nearLocations: result.data.nearLocations,
          remoteOk: result.data.remoteOk,
          expandNearbyCities: result.data.expandNearbyCities ?? false,
          dataSources: result.data.dataSources,
          minAnnualSalaryUsd: result.data.minAnnualSalaryUsd ?? null,
          minAnnualSalaryDraft: formatSalaryForDisplay(result.data.minAnnualSalaryUsd ?? null),
          // GET /preferences has no concept of "touched" -- that's a
          // client-only, this-visit fact about the title field, never
          // something the server answers. `false` here only exists to
          // satisfy PreferencesDraft's shape; discardDraft (below) does
          // not read it, deliberately: that function's scope has always
          // been exactly the fields it resets (titleInclude et al.), not
          // this cluster of local interaction flags -- it doesn't reset
          // `configured`, `suggestedTitles` or `prefilled` either.
          titlesTouched: false,
          // Same reasoning as titlesTouched immediately above: a local,
          // this-visit interaction flag the server has no concept of at
          // all, never actually read by discardDraft (see its own
          // comment) -- `false` here exists only to satisfy
          // PreferencesDraft's shape.
          titlesEmptiedByUser: false,
          // Unlike titlesTouched above, THIS one IS reset by discardDraft
          // (ticket b5ab1b8): it describes which of the chips about to be
          // reverted to are marked "just added", and after a discard those
          // chips are the server's, none of which this visit's merge ever
          // touched. `[]` here is what makes that reset correct.
          newlyAddedTitles: [],
        };
        serverSnapshotRef.current = serverSnapshot;

        // DRAFT RESTORE -- the real correctness question this ticket
        // calls out. Applied HERE, inside the same setState pass as the
        // server values above and strictly BEFORE setLoadState("ready"),
        // rather than in a later effect keyed off loadState === "ready":
        // that's what guarantees the form the user first sees already
        // reflects the merged (server + draft) state, with no
        // intermediate render of empty/server-only fields, and what makes
        // this deterministic against the suggestions/pre-fill effects
        // below -- neither does anything until loadState flips to
        // "ready", so by the time they can run, the draft has already
        // landed.
        //
        // PRECEDENCE, spelled out:
        //   1. Server (GET /preferences) answers first, always -- every
        //      field above is set from it unconditionally, exactly as
        //      before this ticket.
        //   2. A restored draft, if one exists for this user, OVERWRITES
        //      every field it carries, unconditionally -- including over
        //      a non-empty server value. Deliberate: a draft only ever
        //      exists because the user edited something after the last
        //      load/save and never clicked Save, so by definition it is
        //      MORE RECENT than whatever the server has IN THIS BROWSER.
        //      Review fix 3 on this ticket: the parenthetical this used
        //      to carry here ("a draft and a freshly-saved server value
        //      can never both be 'current' at once") was FALSE and has
        //      been removed, not merely softened -- clearPrefsDraft is
        //      per-browser, not server-side (out of scope; see this
        //      module's header comment), so saving in tab B, or on a
        //      phone, leaves tab A holding a now-stale draft. A's own
        //      auto-persist effect rewrites that stale draft on A's very
        //      next keystroke, and the NEXT time A reloads, this exact
        //      precedence rule restores it OVER the newer server state
        //      B just saved -- a real, reachable cross-tab/cross-device
        //      staleness window, not a hypothetical one. Left unfixed
        //      deliberately (out of scope: no storage-event listener, no
        //      cross-tab sync, no server-side draft), but the risk is
        //      real and must be stated as such, not defined away.
        //   3. Title suggestions (the separate effect further below)
        //      only ever reach titleInclude through the EXISTING pre-fill
        //      effect, whose own guard already requires titleInclude to
        //      be EMPTY before touching it, AND
        //      titlesEmptiedByUserRef.current to be false (ticket d1cf7b0
        //      -- originally titlesTouchedRef.current; see that ref's own
        //      declaration comment for why this changed). Restoring the
        //      draft first means:
        //        - a draft with a non-empty titleInclude (even one the
        //          user never saved) blocks suggestions from overwriting
        //          it, exactly like a saved or freshly-typed title
        //          already does;
        //        - a draft with an EMPTY titleInclude and
        //          titlesEmptiedByUser: true (the user populated the
        //          field, by hand or from a suggestion, then removed
        //          every chip ON PURPOSE) ALSO blocks suggestions -- this
        //          is the bcbb1ee adversarial review's one blocking
        //          finding, as refined by d1cf7b0: before titlesTouched
        //          was part of the draft, this case was indistinguishable
        //          from the one below, and the pre-fill effect would
        //          silently resurrect the chips the user had just deleted
        //          the moment suggestions arrived, under a banner claiming
        //          it had "restored your unsaved changes" -- it had, but
        //          then also undid one of them. titlesTouched alone
        //          overcorrected this (see ticket d1cf7b0): it also went
        //          true on an uncommitted keystroke that never touched
        //          titleInclude at all, which this field does not;
        //        - a draft with an EMPTY titleInclude and
        //          titlesEmptiedByUser: false (the user hadn't reached
        //          titles yet, OR had typed and deleted a character
        //          without ever committing a chip) leaves that guard's
        //          condition exactly as it would be with no draft at all,
        //          so suggestions still pre-fill normally.
        //      No new rule needed beyond restoring titlesTouchedRef and
        //      titlesEmptiedByUserRef themselves here, before
        //      setLoadState("ready") just like every other field --
        //      guaranteed by #1 above (a title fetch takes at least one
        //      more network round trip than this synchronous block can)
        //      to land before the pre-fill effect's one-shot decision
        //      does.
        if (currentUserId !== null) {
          const draft = loadPrefsDraft(currentUserId);
          if (draft !== null) {
            setTitleInclude(draft.titleInclude);
            setNearLocations(draft.nearLocations);
            setRemoteOk(draft.remoteOk);
            setExpandNearbyCities(draft.expandNearbyCities);
            setDataSources(draft.dataSources);
            setMinAnnualSalaryUsd(draft.minAnnualSalaryUsd);
            setMinAnnualSalaryDraft(draft.minAnnualSalaryDraft);
            // Recomputed from the restored draft string, never trusted as
            // stored -- same posture the field's own onChange/onBlur
            // handlers already have toward minAnnualSalaryDraft.
            setMinAnnualSalaryError(parseSalaryInput(draft.minAnnualSalaryDraft).error);
            // THE BLOCKING FIX (bcbb1ee review). This ref still has to be
            // restored synchronously here, in the same pass as
            // titleInclude above -- not left to catch up via a later
            // render -- even though titlesEmptiedByUserRef just below is
            // what the pre-fill effect and the suggestions retry loop
            // actually guard on now (ticket d1cf7b0): titlesTouched keeps
            // doing its own job for the Save gate (suggestionsLoading),
            // which reads the `titlesTouched` STATE value set just below,
            // and that gate needs this ref/state pair in place from the
            // very first render too. Setting it to `false` when the draft
            // itself says `false` is a no-op (it's already false on a
            // fresh mount), so this is safe for the "never reached
            // titles" case too.
            titlesTouchedRef.current = draft.titlesTouched;
            setTitlesTouched(draft.titlesTouched);
            // ticket d1cf7b0: same synchronous-pass treatment as
            // titlesTouchedRef immediately above, and for the identical
            // reason -- this is what the pre-fill effect and the
            // suggestions retry loop actually guard on now, so it has to
            // be in place before either can run. For an old-shape draft
            // that predates this field, prefsDraft.ts's
            // normalizePreferencesDraft already derived the value this
            // restores, from that SAME draft's titleInclude and
            // titlesTouched -- nothing here needs to know that happened.
            titlesEmptiedByUserRef.current = draft.titlesEmptiedByUser;
            // ticket b5ab1b8: restores which chips are marked "just added
            // from a later resume". Same synchronous-pass treatment as
            // every other restored field above -- this is what makes the
            // marker survive a reload (one of this ticket's own
            // acceptance criteria), not just the chips it's attached to.
            setNewlyAddedTitles(draft.newlyAddedTitles);
            setDraftRestored(true);
          }
        }

        setLoadState("ready");
      } catch {
        if (!cancelled) setLoadState("error");
      }
    }

    load();

    return () => {
      cancelled = true;
    };
  }, []);

  // Auto-persists the draft (ticket bcbb1ee) -- fires on every change to
  // any field this ticket scopes in, once the page is `ready` and a
  // `userId` is known (both null/"loading" mean there's nothing safe to
  // key a write with yet). Writing straight from state on every change,
  // rather than from each individual onChange handler, is deliberate:
  // every one of these fields already funnels through plain `useState`
  // setters, so watching the state itself is the one place that's
  // guaranteed to see every edit, present and future, without having to
  // remember to add a persist call to a new handler later.
  //
  // THE FIRST RUN AFTER "ready" IS DELIBERATELY SKIPPED (persistArmedRef).
  // Without this, the very first time the page becomes ready, this
  // effect would fire with the just-loaded (server + restored-draft)
  // values and write them straight back out again -- a "draft" that is
  // really just an echo of what was already loaded, with nothing unsaved
  // in it. A user who changes nothing and reloads would then see the
  // "Restored your unsaved changes" banner on every single visit, which
  // is exactly the false alarm the ticket's "indicator appears only when
  // a draft was actually restored" criterion rules out. Arming on the
  // SECOND run (the first real edit, whenever it comes) fixes that.
  //
  // discardDraft (below) deliberately resets this ref back to `false`
  // before it resets the fields to the server snapshot, for the identical
  // reason: those resets are a SYNC back to server state, not a new edit,
  // and without re-disarming, this effect would otherwise fire right
  // after discardDraft's own setState calls and immediately write the
  // just-cleared draft straight back into localStorage.
  //
  // titlesTouchedRef.current (bcbb1ee review's blocking fix), not the
  // `titlesTouched` state value, and deliberately NOT in the dependency
  // array below. Reading the ref still sees the latest value on every run
  // of this effect that DOES fire: markTitlesTouched sets the ref and the
  // state together, synchronously, so whenever a chip is actually added or
  // removed (which changes titleInclude -- already a dependency here), the
  // render this effect runs against already has the updated ref value
  // closed over. What the ref buys over the state value is NOT re-arming
  // this effect on its own: onDraftInput also calls markTitlesTouched on
  // every keystroke into the title field's half-typed text, before any
  // chip is committed, and that half-typed text is never itself part of
  // the draft (see PreferencesDraft's own comment on titlesTouched) -- so
  // a stray keystroke that's never committed into a chip and never
  // touches any other field must not arm a persist on its own. If
  // `titlesTouched` were a dependency, it would.
  //
  // `newlyAddedTitles` (ticket b5ab1b8) IS a dependency here, unlike
  // titlesTouchedRef above -- it's read from the `newlyAddedTitles` STATE
  // value, not a ref, because every writer of it (the pre-fill effect's
  // merge branch, handleTitleChange's pruning, discardDraft's reset) is
  // already a normal setState the component re-renders for, so there's no
  // async-loop reason to need a ref mirror the way titlesTouched does for
  // the suggestions retry loop. Needing it in the dependency array is the
  // whole point: a later-resume merge must persist its marker the same
  // visit it happens, or a reload before the user's next keystroke would
  // restore the merged chips with no marker at all.
  useEffect(() => {
    if (loadState !== "ready" || userId === null) return;
    if (!persistArmedRef.current) {
      persistArmedRef.current = true;
      return;
    }
    savePrefsDraft(userId, {
      titleInclude,
      nearLocations,
      remoteOk,
      expandNearbyCities,
      dataSources,
      minAnnualSalaryUsd,
      minAnnualSalaryDraft,
      titlesTouched: titlesTouchedRef.current,
      titlesEmptiedByUser: titlesEmptiedByUserRef.current,
      newlyAddedTitles,
    });
  }, [
    loadState,
    userId,
    titleInclude,
    nearLocations,
    remoteOk,
    expandNearbyCities,
    dataSources,
    minAnnualSalaryUsd,
    minAnnualSalaryDraft,
    newlyAddedTitles,
  ]);

  // Loads the signed-in user's resumes (ticket 7dff538). Deliberately a
  // SEPARATE fetch/effect from GET /preferences above, since it's a
  // different resource -- see ResumeLoadState's comment. Does not itself
  // redirect on 401: GET /preferences' own 401 handler above already owns
  // that redirect, and in the ordinary case both requests race from the
  // same signed-in-or-not session, so letting this one just report
  // "error" on 401 (never crashing the rest of the page) is enough.
  useEffect(() => {
    let cancelled = false;

    async function loadResumes() {
      const result = await listResumes();
      if (cancelled) return;
      if (!result.ok) {
        setResumeLoadState("error");
        return;
      }
      // `?? []`, and not just `result.data.resumes` directly: same posture
      // as the nearbyCityWarnings/minAnnualSalaryUsd guards above --
      // result.data is only `as`-cast to ListResumesResponse at the fetch
      // boundary (lib/api.ts), never actually validated against it, so a
      // real server (or a test mock stubbed for an unrelated response
      // shape) answering without a `resumes` array must not crash this
      // page or the resume section below it.
      setResumes(Array.isArray(result.data?.resumes) ? result.data.resumes : []);
      setResumeLoadState("ready");
    }

    loadResumes();

    return () => {
      cancelled = true;
    };
  }, []);

  // Defaults the "Add a resume" name field to the next number once
  // resumes have loaded -- epic 2876bb5 decision 2's revision. Runs at
  // most once per page visit (addResumeNameDefaultedRef), so it never
  // overwrites a name the user already typed, including after a
  // successful add (handleAddResume sets the NEXT default directly,
  // rather than letting this effect re-fire).
  useEffect(() => {
    if (resumeLoadState !== "ready" || addResumeNameDefaultedRef.current) return;
    addResumeNameDefaultedRef.current = true;
    setAddResumeName(`Resume ${resumes.length + 1}`);
  }, [resumeLoadState, resumes]);

  // Waits for GET /preferences to answer (loadState === "ready") before
  // ever calling GET /preferences/suggested-titles -- NOT fetched in
  // parallel with it anymore. That used to be true (see git history), but
  // ticket f1e686b needs to know `configured` before deciding whether to
  // fetch at all: once the user has ANY saved preferences row, suggestions
  // must never be fetched, not just never pre-filled (design ticket
  // 56050f5) -- and `configured` only exists once GET /preferences has
  // answered. The trade-off is one round trip's worth of added latency
  // before this fetch can start, for every user, not just configured ones;
  // GET /preferences is a single indexed lookup, so this is cheap compared
  // to the Claude call the suggestions themselves may still be waiting on.
  //
  // RE-FETCH WHILE PENDING. For a first-time user, sign-in starts the
  // resume analysis and redirects straight here -- long before one Claude
  // call over a PDF can finish -- so the first answer is usually "no titles
  // yet, pending: true". While that holds, ask again on
  // SUGGESTION_RETRY_DELAYS_MS's backoff, but only while a pre-fill could
  // still happen: stop as soon as titles arrive, pending turns false, a
  // request fails, the user starts typing or editing titles, saved titles
  // turn out to exist, or the schedule runs out (bounded, never forever).
  // Unmounting stops it too.
  //
  // RE-ARMED BY A RESUME ADDED ON THIS PAGE (ticket 5d018d4), via
  // `resumeAnalysisNonce` in the dependency array below -- see that
  // state's own comment. React's own effect teardown is what serialises
  // the loops: the cleanup below runs before the next run of this effect,
  // cancelling the old loop and clearing both of its timers, so two adds
  // in quick succession produce one live loop, not two, and no orphaned
  // timer. The fresh run also gets its OWN `gateBackstop` below, which is
  // what keeps the never-stuck guarantee true per analysis rather than
  // only for the first one.
  //
  // A RE-ARMED LOOP WAITS ON A DIFFERENT CONDITION, and it has to --
  // `keepPolling` below. The mount-time loop only ever polls while a
  // pre-fill is still possible, which is right for it: with nothing to
  // fill, the answer cannot be shown anywhere. But a resume added here is
  // a user ACTION that started a known analysis, and by then the field is
  // usually already populated (from the first resume, from a saved row,
  // or from a restored bcbb1ee draft), so the mount-time condition would
  // abandon the poll on its first iteration and the gate would release
  // immediately -- which is precisely Nicole's bug. For that loop the
  // server's `pending` flag alone decides, and the schedule's length
  // still bounds it.
  useEffect(() => {
    if (loadState !== "ready") return;

    // A saved preferences row exists and the user has NOT added a resume
    // on this page during this visit -- never fetch suggestions,
    // regardless of whether titleInclude is currently empty (ticket
    // f1e686b). `suggestedTitles` is set directly to "nothing to suggest"
    // so the rest of the page (suggestionsLoading, the pre-fill effect
    // below) behaves exactly as it does once a real empty answer arrives.
    //
    // THE NONCE DISJUNCT IS TICKET df070c1, and it is one of the two
    // guards that had to fall together for Nicole's decision of
    // 2026-12-29: "I'd love for it to behave as you described, just like
    // a new user situation on already saved preferences." Before it, a
    // configured user who added a resume here got ZERO fetches --
    // measured on main, not inferred -- so no spinner, no Save gate and
    // no chips, while an unconfigured user got the whole b5ab1b8
    // auto-add-with-attribution experience. Neutralising only
    // handleAddResume's own `configured` check changed nothing, because
    // this early return put the empty list straight back on the re-run
    // the nonce triggered.
    //
    // WHY MOUNT-TIME STILL NEVER FETCHES FOR A CONFIGURED USER, and why
    // that half of f1e686b is load-bearing rather than merely retained:
    // this route RECORDS what it serves as "seen", and
    // upsertSearchPreferences' second statement dismisses every seen
    // title that a later save does not contain. A mount-time serve to a
    // configured user would be recorded as seen while landing nowhere --
    // the pre-fill branches all decline a populated field without a
    // resume add behind them -- so her next save of any unrelated field
    // would silently and permanently dismiss titles she was never shown
    // acting on. (That is exactly finding F1 of the rejected offer
    // design on this same ticket.) Behind a resume add the invariant
    // holds instead: what is served is auto-added to the field, so
    // served implies in-the-field again, which is the invariant 43b1ee8
    // relied on. Hence the nonce, not a blanket removal.
    if (configured && resumeAnalysisNonce === 0) {
      setSuggestedTitles([]);
      return;
    }

    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    // Wall-clock backstop, independent of loadSuggestions' retry loop
    // below. SUGGESTION_RETRY_DELAYS_MS bounds the GAPS BETWEEN ANSWERS --
    // it says nothing about how long any ONE `getSuggestedTitles()` call
    // may take to answer, and that call has no AbortController or
    // deadline of its own. A request that never settles (a resumed
    // sleeping laptop, a dead-but-open keep-alive socket, a captive
    // portal, a hung body read) would otherwise leave `suggestedTitles`
    // `null` forever, which since this ticket means Save stays disabled
    // forever -- exactly the "button must never be permanently stuck"
    // failure mode this whole gate is conditioned on not having. This
    // timer fires once, in wall time, at the same total the retry
    // schedule would take if every answer came back instantly, and only
    // ever WIDENS what's already there (`current ?? []`): it can never
    // clobber titles that did arrive, and if a real answer lands after
    // this fires, prefillDecidedRef is already set, so it's a no-op --
    // identical to today's window-exhausted semantics.
    const gateBackstop = setTimeout(
      () => setSuggestedTitles((current) => current ?? []),
      SUGGESTION_RETRY_DELAYS_MS.reduce((total, ms) => total + ms, 0),
    );

    // titlesEmptiedByUserRef, not titlesTouchedRef (ticket d1cf7b0 fix):
    // before this, a single keystroke that never became a chip set
    // titlesTouchedRef and permanently ended this loop, the same visit,
    // with `setSuggestedTitles([])` -- so even though the pre-fill
    // effect's OWN guard might otherwise allow a pre-fill, there was
    // nothing left to pre-fill WITH. titlesEmptiedByUserRef only goes
    // true on an actual chip removal (handleTitleChange), never on a
    // stray keystroke, so a typo the user deletes no longer abandons the
    // poll.
    const prefillStillPossible = () =>
      !titlesEmptiedByUserRef.current && titleIncludeRef.current.length === 0;

    // True only for a loop armed by a resume added ON this page (ticket
    // 5d018d4). Deliberately NOT a function of titlesTouched OR
    // titlesEmptiedByUser: a loop the user started by uploading a resume
    // must not be killed by a stray keystroke in the title field, or by
    // having emptied an earlier, unrelated set of chips.
    const startedByAddedResume = resumeAnalysisNonce > 0;
    const keepPolling = () => startedByAddedResume || prefillStillPossible();

    async function loadSuggestions() {
      for (let attempt = 0; ; attempt += 1) {
        // getSuggestedTitles never rejects. A 401 here is ignored on
        // purpose: GET /preferences gets the same 401 and owns the redirect.
        const result = await getSuggestedTitles();
        if (cancelled) return;
        if (!result.ok) {
          setSuggestedTitles([]);
          return;
        }

        const { suggestedTitles: titles, pending } = result.data;
        // `titles.length === 0` is deliberately NOT part of the re-armed
        // loop's condition (ticket 5d018d4). GET /preferences/suggested-
        // titles answers with the UNION over every analysed resume, so
        // while resume 2 is being analysed it keeps answering resume 1's
        // titles with `pending: true` -- a non-empty answer that means
        // "still working", not "done". Treating it as done is why the
        // gate released instantly for a second resume even once the loop
        // re-armed. `pending` is the only honest signal here, and it is
        // reliable: POST /resumes claims the analysis synchronously in
        // schedule() before it answers (apps/api/src/resumes/analysis.ts),
        // so the first poll after a successful upload already sees it.
        const keepWaiting =
          pending &&
          (startedByAddedResume || titles.length === 0) &&
          keepPolling() &&
          attempt < SUGGESTION_RETRY_DELAYS_MS.length;
        if (!keepWaiting) {
          setSuggestedTitles(titles);
          return;
        }

        await new Promise<void>((resolve) => {
          timer = setTimeout(resolve, SUGGESTION_RETRY_DELAYS_MS[attempt]);
        });
        if (cancelled) return;
        if (!keepPolling()) {
          setSuggestedTitles([]);
          return;
        }
      }
    }

    loadSuggestions();

    return () => {
      cancelled = true;
      if (timer !== undefined) clearTimeout(timer);
      clearTimeout(gateBackstop);
    };
  }, [loadState, configured, resumeAnalysisNonce]);

  // Pre-fill, once both requests have finished -- EXCEPT for ticket
  // b5ab1b8's branch below, this is still only for a user whose loaded
  // titleInclude is EMPTY (first time through onboarding, or never set
  // any) and who has not touched the title field yet: a user's own saved
  // or freshly typed titles are never replaced by this branch.
  //
  // Whichever of the two requests finishes last triggers the decision;
  // either order works. Suggestions become ordinary chips (removable, and
  // saved only when the user clicks Save, like any other edit) -- there is
  // no separate "suggested" state per chip.
  useEffect(() => {
    if (loadState !== "ready" || suggestedTitles === null || prefillDecidedRef.current) return;
    prefillDecidedRef.current = true;

    // A resume added ON THIS PAGE is what distinguishes "plain pre-fill
    // into an empty field" (unchanged since before ticket b5ab1b8) from
    // "a later resume's titles, merged into an already-curated field,
    // with attribution" (that ticket's own job) -- see
    // resumeAnalysisNonce's own comment for why this is the right signal:
    // it is only ever bumped by a user action (handleAddResume) that
    // started a known analysis, never by the ordinary mount-time fetch.
    const addedResumeThisVisit = resumeAnalysisNonce > 0;

    if (!addedResumeThisVisit) {
      // titlesEmptiedByUserRef, not titlesTouchedRef (ticket d1cf7b0 fix):
      // the question this guard answers is "did the user deliberately
      // empty this field", not "did the user touch this field at all" --
      // see titlesEmptiedByUserRef's own declaration comment. Before this
      // fix, a keystroke that was typed and deleted without ever
      // committing a chip set titlesTouchedRef and permanently blocked
      // this branch, even though nothing the user did should be read as
      // a decision about the suggestions.
      if (
        titlesEmptiedByUserRef.current ||
        titleInclude.length > 0 ||
        suggestedTitles.length === 0
      ) {
        return;
      }
      // Review fix 1 on ticket bcbb1ee: re-disarm the auto-persist effect
      // before setting titleInclude here, the same treatment discardDraft
      // gives its own field resets and for the identical reason. Without
      // this, a first-time user whose suggestions arrive AFTER the
      // auto-persist effect's first ("ready") run has already been
      // consumed -- which is the common case, since this pre-fill can only
      // run once loadState is "ready" -- would have this setTitleInclude
      // trip that effect immediately, writing out a "draft" consisting
      // entirely of the machine pre-fill, even though the user typed
      // nothing at all. On the next load, that produces a false "Restored
      // your unsaved changes" banner over changes the user never made, AND
      // (worse) a non-empty titleInclude that suppresses the
      // "Started from your resume" note, mislabelling the provenance of
      // these exact chips. Re-arming happens naturally on the next real
      // edit, same as it does after discardDraft.
      persistArmedRef.current = false;
      setTitleInclude(suggestedTitles);
      setPrefilled(true);
      return;
    }

    // From here, resumeAnalysisNonce > 0: this decision was triggered by a
    // resume added on this page. titlesEmptiedByUserRef, not
    // titlesTouchedRef, for the identical reason as the plain pre-fill
    // branch above (ticket d1cf7b0).
    if (titleInclude.length === 0 && !titlesEmptiedByUserRef.current) {
      // Nothing curated yet when the (possibly consolidated) answer for
      // the add arrives -- the 5d018d4 review's finding F3: resume 2 was
      // added while resume 1's MOUNT-TIME loop was still polling, so by
      // the time the merged answer lands, titleInclude never got the
      // chance to hold anything. Treated exactly like the plain
      // first-time pre-fill above (same note, no attribution): there is
      // nothing "already there" for a later title to be added NEXT TO, so
      // every chip here arrived at once and "just added from <resume>"
      // would misdescribe titles that are just as much resume 1's.
      if (suggestedTitles.length === 0) return;
      persistArmedRef.current = false;
      setTitleInclude(suggestedTitles);
      setPrefilled(true);
      return;
    }

    // THE b5ab1b8 CASE: a resume was added on this page, and the title
    // field already holds curated chips -- typed by hand, pre-filled from
    // an earlier resume, or restored from a draft. Nicole's decision,
    // recorded on ticket 5d018d4's comment thread: a later resume's
    // suggested titles are auto-added exactly like the first resume's
    // already are, visibly marked with which resume produced them.
    // Deliberately NOT gated on titlesTouchedRef.current, unlike the
    // branches above -- per that decision's constraint 2, bcbb1ee's
    // titlesTouched is a per-FIELD "never touch this field again" bit,
    // and honouring it here would mean the users who have curated
    // anything never receive later-resume titles at all. The rule that
    // DOES still hold (constraint 1, f1e686b/43b1ee8) is per-TITLE, and
    // it's enforced below without this component doing anything extra to
    // enforce it -- see the comment on `toAdd`.
    const previousAnswer = previousSuggestedTitlesRef.current;
    // "The titles that are new since the last answer" -- see
    // previousSuggestedTitlesRef's own comment for why the diff is
    // against the PREVIOUS API ANSWER, not against titleInclude.
    const newlyArrivedFromThisResume = suggestedTitles.filter(
      (title) => !previousAnswer.includes(title),
    );
    // Only actually ADD what isn't already a chip -- additive means "add
    // what's missing", not "risk a literal duplicate chip" for a title
    // that already arrived (from an earlier resume, or typed by hand) and
    // also happens to be in this resume's answer. A previously-CLEARED
    // title is never a concern here: GET /preferences/suggested-titles
    // already subtracts every dismissed title, by normalised key (ticket
    // 43b1ee8), from the union before this component ever sees it -- so
    // `suggestedTitles`, and therefore `newlyArrivedFromThisResume`, can
    // never contain one. f1e686b's rule holds with no client-side
    // re-check needed; this component simply never receives a cleared
    // title to resurrect.
    //
    // THAT SENTENCE STOPPED BEING THEORETICAL WITH TICKET df070c1. Until
    // this branch became reachable for a CONFIGURED user, no title had
    // ever been through the formal dismissal mechanism by the time it
    // ran (a dismissal is recorded by a save, and a save used to end
    // suggestions forever), so the only resurrection this branch could
    // actually face was an in-session chip removal. It now runs for a
    // user whose `seen_job_titles` rows carry real `dismissed_at`
    // values, and Nicole's constraint -- "if they've deliberately
    // deleted Project Manager, that shouldn't do it" -- rests entirely
    // on the server's subtraction being applied to THIS answer. This
    // code must therefore keep adding only out of `suggestedTitles`,
    // never out of any wider list (GET /resumes' own
    // `suggestedTitles`, say): the server's answer is the only list
    // that has had dismissals taken out of it.
    const toAdd = newlyArrivedFromThisResume.filter((title) => !titleInclude.includes(title));
    if (toAdd.length === 0) return;

    const fromResumeName = pendingAddedResumeNameRef.current ?? "a resume you just added";
    // Deliberately NOT re-disarming persistArmedRef here, unlike both
    // plain-pre-fill branches above: this write must SURVIVE A RELOAD
    // (one of this ticket's own acceptance criteria), so -- unlike a
    // machine pre-fill into an empty, never-touched field, which a fresh
    // mount can always reproduce on its own -- it has to persist as an
    // ordinary draft edit, not be treated as a no-op echo of what was
    // just loaded.
    setTitleInclude([...titleInclude, ...toAdd]);
    setNewlyAddedTitles((current) => [
      ...current.filter((entry) => entry?.title != null && !toAdd.includes(entry.title)),
      ...toAdd.map((title) => ({ title, fromResumeName })),
    ]);
  }, [loadState, suggestedTitles, titleInclude, resumeAnalysisNonce]);

  function markTitlesTouched() {
    if (titlesTouchedRef.current) return;
    titlesTouchedRef.current = true;
    setTitlesTouched(true);
  }

  function handleTitleChange(values: string[]) {
    markTitlesTouched();
    // ticket d1cf7b0: the ONE place titlesEmptiedByUserRef is ever set.
    // `titleInclude` here is still the PREVIOUS value (this closure's
    // render), so this is exactly the non-empty -> empty transition by
    // user action that the field means -- never set merely because the
    // field IS empty (a user who never added a chip reaches this
    // function having removed nothing), and never unset once true (see
    // its own declaration comment for why that's fine: every reader
    // already pairs it with its own titleInclude.length === 0 check).
    if (titleInclude.length > 0 && values.length === 0) {
      titlesEmptiedByUserRef.current = true;
    }
    setTitleInclude(values);
    // Prunes newlyAddedTitles (ticket b5ab1b8) to exactly the chips still
    // present -- the invariant PreferencesDraft's own field comment
    // states. `values` is the FULL next list (ChipInput's contract,
    // whether this run is an add or a remove), so a marked title that's
    // no longer in it was just removed and its marker is now meaningless;
    // leaving it would let the marker reappear, wearing the old
    // attribution, if the exact same text were ever typed back in by
    // hand -- a small but needless resurrection this keeps from
    // happening.
    setNewlyAddedTitles((current) =>
      current.filter((entry) => entry?.title != null && values.includes(entry.title)),
    );
  }

  // Only worth showing while suggestions could still land in the field --
  // which until ticket 5d018d4 meant exactly "while a pre-fill could
  // still happen", and now also covers an analysis started by a resume
  // added on this page (see the nonce disjunct at the end of this
  // comment). Ticket 4c74773 also uses this exact condition to gate the
  // Save button
  // (below): `suggestedTitles` only stays `null` while the suggestions
  // effect's retry loop above is actually still running -- it is set to
  // a real value (titles, or `[]` for "nothing to suggest") the instant
  // that loop stops, for ANY reason: titles arrived, a fetch failed, the
  // retry schedule ran out, or there was never a loop to begin with
  // (`configured` true with no resume added this visit -- ticket
  // df070c1 narrowed that early return from "configured" to "configured
  // and resumeAnalysisNonce === 0" -- or a non-empty titleInclude
  // already loaded). So this can never stay `true` once the loop itself
  // is done, which is what keeps the Save button from ever being
  // permanently stuck. The narrowing adds no new way for this to stay
  // true: a configured user who adds a resume now gets a FULL run of
  // that effect, which re-establishes every one of its non-null exits,
  // its own `gateBackstop` included.
  //
  // `titlesTouched` itself (bcbb1ee) now has a THIRD way to become `true`
  // beyond the two above (a keystroke in the title field; adding/removing
  // a chip): restored from a draft at load time, before this page's first
  // render. That can only ever make this flag resolve to `false` SOONER
  // (a restored-touched draft disables the gate from the very first
  // render, same as an in-session touch already did) -- it adds no new
  // way for `suggestionsLoading` to become or stay `true`, so the
  // never-permanently-stuck property above is unaffected.
  //
  // THE `resumeAnalysisNonce` DISJUNCT (ticket 5d018d4) is what makes this
  // flag mean "an analysis is in flight" rather than only "we have no
  // titles yet and might get some". Those two readings coincide for the
  // FIRST resume and for nothing after it: once any titles exist --
  // pre-filled from resume 1, loaded from a saved row, or restored from a
  // bcbb1ee draft -- `titleInclude.length === 0` can never be true again
  // this visit, so before this ticket no later resume could gate Save at
  // all, which is exactly the bug Nicole hit minutes after 4c74773
  // merged. A resume added ON this page is a user action that starts a
  // known analysis, so from the first such add onward the extra "and we
  // have nothing yet" precondition is simply dropped.
  //
  // IT DOES NOT WEAKEN THE NEVER-STUCK GUARANTEE, and that is the whole
  // reason it is shaped as an extra disjunct on the EXISTING
  // `suggestedTitles === null` term rather than as a parallel
  // "analysisInFlight" boolean of its own. The guarantee rests entirely
  // on the invariant stated above -- `suggestedTitles` is set to a
  // non-null value on every exit from the suggestions effect, including
  // the `configured` early return, every loop exit (titles arrived, the
  // answer says done, a fetch failed, the schedule ran out) and, for a
  // request that never settles at all, `gateBackstop`'s unconditional
  // wall-clock fire -- and a re-armed loop is a full re-run of that same
  // effect, so it re-establishes every one of those exits, its own
  // backstop included. handleAddResume re-opens the gate by setting
  // `suggestedTitles` back to `null`; nothing else in this component ever
  // does, so there is no second mechanism that has to be kept in sync.
  // A separate boolean would have had to be released correctly by hand on
  // each of those paths, which is the trap ticket 4c74773's reviewer
  // found and this deliberately avoids.
  const suggestionsLoading =
    suggestedTitles === null &&
    (resumeAnalysisNonce > 0 || (titleInclude.length === 0 && !titlesTouched));

  function toggleDataSource(id: DataSourceId) {
    setDataSources((current) =>
      current.includes(id) ? current.filter((value) => value !== id) : [...current, id],
    );
  }

  /**
   * "Discard" next to the restored-draft banner (ticket bcbb1ee). Drops
   * the stored draft and reverts every field it covers back to the
   * server snapshot captured at load time (serverSnapshotRef) -- no
   * second GET /preferences round trip needed, since that snapshot is
   * exactly what the server last answered.
   *
   * Resets persistArmedRef to false BEFORE the field resets below: those
   * resets are about to fire the auto-persist effect's dependencies
   * (titleInclude et al. are all changing), and without re-disarming it
   * first, that effect would immediately write the just-cleared draft
   * straight back into localStorage -- see that effect's own comment.
   */
  function discardDraft() {
    if (userId !== null) {
      clearPrefsDraft(userId);
    }
    const snapshot = serverSnapshotRef.current;
    if (snapshot !== null) {
      persistArmedRef.current = false;
      setTitleInclude(snapshot.titleInclude);
      setNearLocations(snapshot.nearLocations);
      setRemoteOk(snapshot.remoteOk);
      setExpandNearbyCities(snapshot.expandNearbyCities);
      setDataSources(snapshot.dataSources);
      setMinAnnualSalaryUsd(snapshot.minAnnualSalaryUsd);
      setMinAnnualSalaryDraft(snapshot.minAnnualSalaryDraft);
      setMinAnnualSalaryError(null);
      // ticket b5ab1b8: resets to the snapshot's `[]` (see its own
      // comment above) -- the chips being reverted to are the server's,
      // none of which this visit's later-resume merge ever touched.
      setNewlyAddedTitles(snapshot.newlyAddedTitles);
    }
    setDraftRestored(false);
  }

  const selectedResumeCount = resumes.filter((resume) => resume.selectedForScoring).length;
  const atResumeSelectionCap = selectedResumeCount >= MAX_SELECTED_RESUMES_FOR_SCORING;

  /**
   * Checks or unchecks one resume for scoring. Saves IMMEDIATELY via
   * PUT /resumes/selected-for-scoring (ticket 7dff538) -- see
   * ResumeLoadState's comment for why this doesn't wait for the page's
   * own "Save search preferences" button.
   *
   * Sends the FULL next desired set, computed from the current loaded
   * resumes list plus or minus the one id that changed -- never just the
   * one id that was clicked -- matching PUT /resumes/selected-for-
   * scoring's full-replace contract (saveSelectedResumesForScoring's own
   * comment in lib/api.ts).
   *
   * Optimistic-free on purpose: this flips the checkbox only once the
   * server confirms, by setting `resumes` from the response rather than
   * from local state, so a failed save (including a too_many_selected
   * race against another tab) never leaves a checkbox showing a
   * selection that was never actually persisted -- the exact "render
   * honestly, don't fake a checked box" requirement this ticket calls
   * out for the zero-selected case applies here too.
   */
  async function toggleResumeSelected(resumeId: string, checked: boolean) {
    const currentlySelected = resumes.filter((r) => r.selectedForScoring).map((r) => r.id);
    const nextSelected = checked
      ? [...currentlySelected, resumeId]
      : currentlySelected.filter((id) => id !== resumeId);

    setResumeSelectionSaving(true);
    setResumeSelectionError(null);
    const result = await saveSelectedResumesForScoring(nextSelected);
    setResumeSelectionSaving(false);

    if (!result.ok) {
      setResumeSelectionError(
        result.tooManySelected
          ? (result.message ??
              `At most ${MAX_SELECTED_RESUMES_FOR_SCORING} resumes may be selected for scoring at a time.`)
          : "Something went wrong saving your resume selection. Mind trying again?",
      );
      return;
    }

    setResumes(result.data.resumes);
  }

  function startRenameResume(resume: ResumeSummaryResponse) {
    setRenamingResumeId(resume.id);
    setRenameDraft(resume.name);
    setRenameError(null);
  }

  function cancelRenameResume() {
    setRenamingResumeId(null);
    setRenameDraft("");
    setRenameError(null);
  }

  /**
   * Saves a rename via PATCH /resumes/:id. Blocks client-side on an empty
   * (post-trim) name, same posture as "Add a resume" below -- there is a
   * session here and no conversion step to protect, so blocking is fine
   * (epic 2876bb5 decision 2's revision).
   */
  async function saveRenameResume(resumeId: string) {
    const trimmed = renameDraft.trim();
    if (trimmed === "") {
      setRenameError("Name is required.");
      return;
    }

    setRenameSaving(true);
    setRenameError(null);
    const result = await renameResume(resumeId, trimmed);
    setRenameSaving(false);

    if (!result.ok) {
      // Surfaces the server's own precise 400 message (e.g. a name over
      // the length cap) when there is one, rather than always falling
      // back to a generic retry invitation (review fix F3) -- same
      // posture saveSelectedResumesForScoring's too_many_selected already
      // has, just applied here too.
      setRenameError(
        result.message ?? "Something went wrong renaming this resume. Mind trying again?",
      );
      return;
    }

    // Updates the one renamed resume IN PLACE -- no reload, and no
    // re-fetch of the whole list -- so the new name shows immediately
    // (acceptance criterion: "Renaming shows the new name without a
    // reload").
    setResumes((current) =>
      current.map((resume) => (resume.id === resumeId ? result.data : resume)),
    );
    setRenamingResumeId(null);
    setRenameDraft("");
  }

  function handleAddResumeFileChange(event: ChangeEvent<HTMLInputElement>) {
    setAddResumeFile(event.target.files?.[0] ?? null);
  }

  /**
   * Uploads a new resume via POST /resumes (ticket 7dff538's "Add a
   * resume"; the route itself landed with ticket 0c56e1f -- this comment
   * used to carry a caveat that it did not exist in apps/api yet).
   * Repeatable without limit on storage -- only SELECTION is capped at 3.
   *
   * The submit button is already disabled while the name is blank or no
   * file is chosen (see the JSX below), so this re-checks only as a
   * second line of defense, never as the primary enforcement -- same
   * "disabled attribute is the UX reflection, not the real gate" posture
   * SplashPage.tsx documents for its own Sign-in button.
   */
  async function handleAddResume() {
    const trimmedName = addResumeName.trim();
    if (trimmedName === "" || addResumeFile === null) return;

    setAddResumeSaving(true);
    setAddResumeError(null);
    const result = await addResume(addResumeFile, trimmedName);
    setAddResumeSaving(false);

    if (!result.ok) {
      if (result.status === 401) {
        // The session is gone, so there is nothing to retry on this page.
        // Same handling as handleSave's own 401 below and as the GET
        // /preferences load above -- replace, not push, for the same
        // reason they give.
        //
        // Also clears this user's draft (ticket bcbb1ee): a 401 is this
        // app's one actual signal that the session just ended (there is
        // no separate sign-out flow in apps/web yet -- see prefsDraft.ts
        // callers for the other two). `userId` is known here, unlike the
        // GET /preferences load effect's own 401 branch, because this
        // action only runs after that load already succeeded earlier in
        // the same visit.
        if (userId !== null) {
          clearPrefsDraft(userId);
        }
        setLoadState("redirecting");
        navigate("/", { replace: true });
        return;
      }
      if (result.status === 413) {
        // A 413 can NEVER succeed on a retry of the same file, so it must
        // not fall through to the generic "Mind trying again?" below
        // (fable review on ticket 0c56e1f): readBadRequestMessage in
        // lib/api.ts parses a message out of a 400 body only, so a 12MB
        // PDF used to tell the user to try the identical file again. Copy
        // and limit deliberately match SplashPage.tsx's own over-size
        // message for the pre-auth upload, so the two upload paths say the
        // same thing; apps/api enforces it as MAX_RESUME_SIZE_BYTES
        // (resumes/config.ts), per FILE.
        //
        // Deliberately NOT also pre-checking addResumeFile.size before
        // uploading, which is what SplashPage does on its own path: that
        // would save a doomed round trip but produce the same outcome and
        // the same message, and this fix is scoped to the misleading one.
        setAddResumeError(
          `${addResumeFile.name} is over 10MB — try a smaller file, or a plain-text export of it.`,
        );
        return;
      }
      // Same F3 fix as saveRenameResume above: surface the server's own
      // 400 message when there is one, instead of always inviting a
      // retry of input the server already rejected.
      setAddResumeError(
        result.message ?? "Something went wrong adding this resume. Mind trying again?",
      );
      return;
    }

    // THE RESUME JUST UPLOADED IS BEING ANALYSED RIGHT NOW (ticket
    // 5d018d4). POST /resumes schedules that analysis synchronously
    // before it answers, so by the time this line runs the server will
    // already report `pending: true` -- but nothing on this page was
    // asking. Re-open the gate and re-arm the suggestions effect:
    //
    //  - `suggestedTitles` back to `null` is the gate itself (see
    //    `suggestionsLoading`): "we are waiting on an analysis". Nothing
    //    is lost by dropping the previous answer -- the chips it produced
    //    live in `titleInclude`, not here, and the next loop's answer is
    //    the UNION over every analysed resume, so it is a superset of
    //    what this held.
    //  - `prefillDecidedRef` back to false re-opens the once-per-analysis
    //    pre-fill decision, so titles from THIS resume can still land --
    //    into an empty, untouched field exactly as before, or additively
    //    merged into an already-curated one with a visible marker (ticket
    //    b5ab1b8). The pre-fill effect's own guards against overwriting a
    //    populated/touched field without that marker are untouched.
    //  - the nonce is what actually re-runs the effect and tells the gate
    //    an analysis is in flight even with chips already present.
    //  - `previousSuggestedTitlesRef` (ticket b5ab1b8) snapshots whatever
    //    `suggestedTitles` already held, so the pre-fill effect's merge
    //    branch can later diff the NEXT answer against it to find "titles
    //    new since the last answer" -- i.e. attributable to THIS resume.
    //    Only when `suggestedTitles` is actually non-null: if a PREVIOUS
    //    add's loop is still running (this is the second add before the
    //    first one's analysis finished), `suggestedTitles` is already
    //    `null` and there is nothing newer to snapshot -- the existing
    //    baseline, from before either add, is still the right one to
    //    diff the eventual combined answer against.
    //  - `pendingAddedResumeNameRef` (ticket b5ab1b8) records which
    //    resume's name to attribute that merge to, for the chip-level
    //    "just added from <resume>" note. Only set when `suggestedTitles`
    //    is non-null, for the same reason as the baseline above: a SECOND
    //    add landing before the first one's analysis has settled nulls
    //    this out instead of overwriting it, because the name slot is a
    //    single value that can't correctly name two pending adds at once
    //    -- see that branch's own comment (review F1).
    //
    // RUNS FOR EVERY USER, CONFIGURED OR NOT (ticket df070c1). This block
    // used to be wrapped in `if (!configured)`, mirroring the suggestions
    // effect's own f1e686b early return: a user with a saved preferences
    // row was never offered suggestions at all (design ticket 56050f5),
    // so gating Save on an analysis whose results this page would then
    // refuse to show would have disabled the button for a wait with no
    // payoff. Nicole's decision of 2026-12-29 removed the premise rather
    // than the consequence -- a resume added by a user who already has
    // saved preferences now behaves exactly as it does during onboarding
    // ("just like a new user situation on already saved preferences"),
    // because the user should see the effect of what she waited for. The
    // payoff exists now, so the wait is honest.
    //
    // THE OTHER HALF OF THE SAME CHANGE is the nonce disjunct on the
    // suggestions effect's early return. BOTH were required: with that
    // return intact, bumping the nonce here re-ran the effect and the
    // return put `[]` straight back, so this block alone produced no
    // fetch, no gate and no chips -- measured on main.
    if (suggestedTitles !== null) {
      previousSuggestedTitlesRef.current = suggestedTitles;
      pendingAddedResumeNameRef.current = trimmedName;
    } else {
      // A second add before the first one's analysis finished -- the
      // baseline above is deliberately left alone (see comment above),
      // but the name slot is a single value that can only hold ONE
      // resume's name. With two adds pending, naming either one here
      // would misattribute the other's titles once both land. Fall back
      // to the generic label instead (see its use below) rather than
      // guess.
      pendingAddedResumeNameRef.current = null;
    }
    prefillDecidedRef.current = false;
    setSuggestedTitles(null);
    setResumeAnalysisNonce((current) => current + 1);
    const nextResumes = [result.data, ...resumes];
    setResumes(nextResumes);
    setAddResumeFile(null);
    if (addResumeFileInputRef.current) {
      addResumeFileInputRef.current.value = "";
    }
    // Next default name accounts for the resume just added, same "Resume
    // N" numbering as the initial default above.
    setAddResumeName(`Resume ${nextResumes.length + 1}`);
  }

  async function handleSave() {
    // Review fix 2 on ticket 575d166: the save button being merely
    // "disabled while saving" wasn't enough -- a fresh user could type
    // an invalid salary (visible error shown), the button would stay
    // enabled, and clicking Save would PUT the stale minAnnualSalaryUsd
    // (often null, for a first-time setter) and redirect to /dashboard,
    // destroying the error message with no lasting feedback. Guard here
    // too, not just via the button's `disabled` below, in case anything
    // else ever calls this.
    if (minAnnualSalaryError !== null) {
      return;
    }
    setSaveState("saving");
    try {
      const result = await savePreferences({
        titleInclude,
        nearLocations,
        remoteOk,
        expandNearbyCities,
        dataSources,
        // Sent on EVERY save, not just one that edited this field -- see
        // this component's minAnnualSalaryUsd state comment and ticket
        // addb227's gotcha: PUT /preferences has no partial-update variant,
        // so this is read from already-loaded state, never omitted.
        minAnnualSalaryUsd,
      });
      if (!result.ok) {
        if (result.status === 401) {
          // Clears this user's draft (ticket bcbb1ee) -- same reasoning
          // as handleAddResume's own 401 branch above: this is this
          // app's one actual "the session just ended" signal, and
          // `userId` is already known by the time a save can happen.
          if (userId !== null) {
            clearPrefsDraft(userId);
          }
          setLoadState("redirecting");
          navigate("/", { replace: true });
          return;
        }
        setSaveState("error");
        return;
      }
      // A successful save clears the draft (ticket bcbb1ee): PUT
      // /preferences just persisted exactly these fields server-side, so
      // a stale draft must never shadow them on the next load. Cleared
      // here, not inside the load effect's "no draft" path, so there is
      // no window where a reload between this line and the redirect
      // below could still see the old draft.
      if (userId !== null) {
        clearPrefsDraft(userId);
      }
      setNearbyCityWarnings(result.data.nearbyCityWarnings ?? []);
      // Ticket 772ab97: `configured` here is still whatever GET
      // /preferences answered BEFORE this call (or `true` from an earlier
      // successful save this same visit, via the setConfigured(true)
      // below) -- so `!configured` at this exact point means this save is
      // the user's first-ever one. Set the flag before updating
      // `configured`, and before the redirect: DashboardPage reads and
      // clears it once on mount. try/catch because sessionStorage can
      // throw in some privacy modes -- losing a cosmetic highlight isn't
      // worth failing an already-successful save over.
      if (!configured) {
        try {
          window.sessionStorage.setItem(FIRST_SEARCH_PREFS_SAVE_FLAG, "1");
        } catch {
          // Ignored -- see comment above.
        }
      }
      setConfigured(true);

      // Every successful save redirects straight to the dashboard
      // (ticket 95b350a) -- no more first-time-only special case (that was
      // ticket 910924a's isFirstTimeRef, now removed entirely). Replace,
      // not push -- same reasoning as the 401 redirect above: this
      // unasked-for redirect should not leave "/preferences" as a
      // Back-able history entry.
      //
      // Back to "idle" rather than leaving "saving": there's nothing to
      // show on a page that's being navigated away from, and this keeps
      // the Save button from being stuck disabled if navigation doesn't
      // unmount this component immediately.
      setSaveState("idle");
      navigate("/dashboard", { replace: true });
    } catch {
      setSaveState("error");
    }
  }

  if (loadState === "loading" || loadState === "redirecting") {
    return (
      <main className="flex min-h-screen items-center justify-center bg-background text-foreground">
        <output className="text-sm text-muted-foreground">
          Loading your search preferences...
        </output>
      </main>
    );
  }

  if (loadState === "error") {
    return (
      <main className="flex min-h-screen flex-col items-center justify-center gap-2 bg-background px-4 text-center text-foreground">
        <p data-testid="preferences-error" className="text-muted-foreground">
          Something went wrong loading your search preferences. Mind trying again?
        </p>
      </main>
    );
  }

  return (
    <main className="min-h-screen bg-background px-4 py-16 text-foreground">
      <div className="mx-auto max-w-2xl">
        <div className="mb-10">
          <Link
            to="/"
            data-testid="back-to-dashboard-link"
            className="mb-1 inline-block text-sm font-medium text-muted-foreground underline-offset-4 hover:text-foreground hover:underline"
          >
            Back to dashboard
          </Link>
          <h1 className="text-3xl font-bold tracking-tight sm:text-4xl">
            What are you looking for?
          </h1>
          <p className="mt-2 text-lg text-muted-foreground">
            Tell me what to look for, and I'll use this once job search execution exists -- for now
            this just saves.
          </p>
          {/*
            Restore indicator (ticket bcbb1ee). Only ever shown when the
            load effect above actually found and applied a stored draft
            for this user (`draftRestored`) -- never merely because one
            COULD have existed -- so a user who never had unsaved typing
            to lose sees nothing new here. "Discard" reverts every
            draft-covered field back to the server snapshot captured at
            load time, for a user who'd rather start clean than keep
            typing over the restored values.
          */}
          {draftRestored && (
            <output
              data-testid="prefs-draft-restored-banner"
              className="mt-4 block text-sm text-muted-foreground"
            >
              Restored your unsaved changes from last time.{" "}
              <button
                type="button"
                data-testid="prefs-draft-discard-button"
                onClick={discardDraft}
                className="underline underline-offset-4 hover:text-foreground"
              >
                Discard
              </button>
            </output>
          )}
        </div>

        <div className="flex flex-col gap-6">
          <Card>
            <CardHeader>
              <CardTitle htmlFor="city-chip-input" className="text-xl">
                Cities
              </CardTitle>
              <CardDescription id="city-description">
                Places you'd consider commuting to.
              </CardDescription>
            </CardHeader>
            <CardContent>
              <ChipInput
                values={nearLocations}
                onChange={setNearLocations}
                placeholder="Type a city and press Enter"
                testIdPrefix="city"
                // ticket 2d779f4, following 919b07d's pattern: the caption
                // above must be announced with the field even when there's
                // no warning. A warning is APPENDED, never swaps the
                // caption out -- same "never silent" shape as the
                // minimum-salary caveat/error pair.
                ariaDescribedBy={
                  nearbyCityWarnings.length > 0
                    ? "city-description nearby-city-warnings"
                    : "city-description"
                }
              />
              {/*
                Opt-in, UNCHECKED by default (ticket eb99ac9, epic d62da24):
                Nicole's own call -- some searchers want "Seattle" to mean
                the metro area, others would be annoyed to see a Kirkland
                commute they didn't ask for. Label text matches the
                reference app's exact wording (.reference/
                llm-job-search-orchestrator/apps/web/src/components/
                SearchCriteriaForm.tsx).
              */}
              <label className="mt-4 flex items-start gap-2 text-sm">
                <input
                  type="checkbox"
                  data-testid="expand-nearby-cities-checkbox"
                  checked={expandNearbyCities}
                  onChange={(event) => setExpandNearbyCities(event.target.checked)}
                  className="mt-0.5 h-4 w-4 rounded border-border"
                />
                <span>
                  Also include nearby cities — matches postings within 60 miles (straight-line, not
                  driving distance)
                </span>
              </label>
              {/*
                NEVER SILENT (epic d62da24): a nearLocations phrase that
                couldn't resolve must surface why, not just do nothing.
                Rendered right under the checkbox that produces it, same
                "destructive" error-text convention DashboardPage's own
                inline errors use (e.g. its search-trigger-error).
              */}
              {nearbyCityWarnings.length > 0 && (
                <ul
                  id="nearby-city-warnings"
                  data-testid="nearby-city-warnings"
                  role="alert"
                  className="mt-3 list-disc space-y-1 pl-5 text-sm text-destructive"
                >
                  {nearbyCityWarnings.map((warning) => (
                    <li key={warning} data-testid="nearby-city-warning">
                      {warning}
                    </li>
                  ))}
                </ul>
              )}
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle className="text-xl">Remote</CardTitle>
            </CardHeader>
            <CardContent>
              <label className="flex items-center gap-2 text-sm">
                <input
                  type="checkbox"
                  data-testid="remote-ok-checkbox"
                  checked={remoteOk}
                  onChange={(event) => setRemoteOk(event.target.checked)}
                  className="h-4 w-4 rounded border-border"
                />
                Accept confirmed-remote roles anywhere
              </label>
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle htmlFor="min-annual-salary-input" className="text-xl">
                Hide jobs paying under
              </CardTitle>
              <CardDescription id="min-annual-salary-description">
                Only hides postings we can read as annual US dollars whose whole range is below this
                amount.
              </CardDescription>
            </CardHeader>
            <CardContent>
              <input
                type="text"
                inputMode="numeric"
                id="min-annual-salary-input"
                data-testid="min-annual-salary-input"
                value={minAnnualSalaryDraft}
                aria-invalid={minAnnualSalaryError !== null}
                // ticket 919b07d: the caveat above must be announced with
                // the field, not only once something goes wrong (that was
                // the whole bug -- see the CardDescription id above and
                // this file's other aria-describedby sites, e.g. the
                // save-preferences-pending-reason pattern, for the same
                // "id only rendered when the thing it points at exists"
                // shape). An error is APPENDED, never swaps the caveat
                // out: a screen-reader user who already heard the caveat
                // on focus should also hear the error once it appears,
                // not lose the caveat to replace it.
                aria-describedby={
                  minAnnualSalaryError !== null
                    ? "min-annual-salary-description min-annual-salary-error"
                    : "min-annual-salary-description"
                }
                onChange={(event) => {
                  const raw = event.target.value;
                  setMinAnnualSalaryDraft(raw);
                  const { value, error } = parseSalaryInput(raw);
                  setMinAnnualSalaryError(error);
                  // Only update the value actually sent to the server when
                  // parsing succeeds (ticket 575d166) -- a bad keystroke
                  // shows an error below but must not discard whatever
                  // minimum was already in effect.
                  if (error === null) {
                    setMinAnnualSalaryUsd(value);
                  }
                }}
                onBlur={() => {
                  // Nice-to-have from the ticket: once the field is valid,
                  // show the parsed value formatted (e.g. "120,000") so the
                  // user can see what was understood.
                  if (minAnnualSalaryError === null) {
                    setMinAnnualSalaryDraft(formatSalaryForDisplay(minAnnualSalaryUsd));
                  }
                }}
                placeholder="e.g. 120000"
                className="w-full rounded-md border border-border bg-background px-3 py-2 text-sm focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
              />
              {minAnnualSalaryError !== null && (
                <p
                  id="min-annual-salary-error"
                  data-testid="min-annual-salary-error"
                  role="alert"
                  className="mt-2 text-sm text-destructive"
                >
                  {minAnnualSalaryError}
                </p>
              )}
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle className="text-xl">Where to look</CardTitle>
              <CardDescription id="data-sources-description">
                Which sources to check. Live search runs against them. At least one source is needed
                for a search to run.
              </CardDescription>
            </CardHeader>
            <CardContent>
              <div className="grid grid-cols-2 gap-2 sm:grid-cols-2">
                {DATA_SOURCE_IDS.map((id) => (
                  <label key={id} className="flex items-center gap-2 text-sm">
                    <input
                      type="checkbox"
                      data-testid={`data-source-checkbox-${id}`}
                      checked={dataSources.includes(id)}
                      onChange={() => toggleDataSource(id)}
                      // ticket 2d779f4: there is no single control for this
                      // card's caption to attach to -- it's one checkbox per
                      // source -- so, following 919b07d's pattern scaled to
                      // N controls, every checkbox in the group is wired to
                      // the shared caption directly rather than inventing a
                      // group-role wrapper this ticket doesn't ask for.
                      aria-describedby="data-sources-description"
                      className="h-4 w-4 rounded border-border"
                    />
                    {DATA_SOURCE_LABELS[id]}
                  </label>
                ))}
              </div>
            </CardContent>
          </Card>

          {/*
            Ticket 7dff538 (epic 2876bb5 child E). HEADING IS EXACT, per
            the ticket and epic decision 7 -- do not reword it to "Score
            match against...": behind the scenes only scoring is affected,
            but title chips above are themselves derived from resumes, so
            search genuinely is resume-driven, one hop removed. Nicole's
            own words: "users don't know that resumes aren't factored
            in... I don't think that matters."

            Saves itself (see toggleResumeSelected/saveRenameResume/
            handleAddResume above) rather than waiting for this page's own
            Save button -- see ResumeLoadState's doc comment for why.
          */}
          <Card data-testid="resume-selection-card">
            <CardHeader>
              <CardTitle className="text-xl" data-testid="resume-selection-heading">
                Search with and score match against which resumes?
              </CardTitle>
              <CardDescription id="resume-selection-description">
                Up to {MAX_SELECTED_RESUMES_FOR_SCORING} at a time -- checked resumes are what I
                score job matches against.
              </CardDescription>
            </CardHeader>
            <CardContent>
              {resumeLoadState === "loading" && (
                <output
                  data-testid="resume-list-loading"
                  className="block text-sm text-muted-foreground"
                >
                  Loading your resumes...
                </output>
              )}

              {resumeLoadState === "error" && (
                <p data-testid="resume-list-error" className="text-sm text-destructive">
                  Something went wrong loading your resumes. Mind trying again?
                </p>
              )}

              {resumeLoadState === "ready" && (
                <>
                  {/*
                    A user may genuinely have resumes with NONE selected:
                    ticket 2d37e3f (merged as a76ab2e) auto-selects the
                    first resume at link time going forward, but that's a
                    one-time decision made when a resume gets linked to a
                    user, not a standing invariant -- a user linked before
                    it merged, or one whose only resume was later
                    deselected, still has zero selected today. Rendered
                    exactly as GET /resumes answers, nothing pre-checked
                    client-side. See this ticket's own "state to handle
                    honestly rather than fake" requirement.
                  */}
                  {resumes.length === 0 ? (
                    <p data-testid="resume-list-empty" className="text-sm text-muted-foreground">
                      No resumes yet -- add one below.
                    </p>
                  ) : (
                    <ul className="flex flex-col gap-2" data-testid="resume-list">
                      {resumes.map((resume) => {
                        const disabledByCap = !resume.selectedForScoring && atResumeSelectionCap;
                        const isRenaming = renamingResumeId === resume.id;
                        return (
                          <li
                            key={resume.id}
                            data-testid={`resume-row-${resume.id}`}
                            className="flex items-center gap-2 text-sm"
                          >
                            <input
                              type="checkbox"
                              data-testid={`resume-checkbox-${resume.id}`}
                              // This page's other checkbox groups (cities,
                              // remote, data sources) get their accessible
                              // name for free by wrapping the <input> in a
                              // <label>. This row can't do that -- it also
                              // holds a Rename button, and wrapping that in
                              // the same <label> would make clicking Rename
                              // toggle the checkbox too -- so the name is
                              // set explicitly instead (review fix F4).
                              aria-label={resume.name}
                              // ticket 2d779f4: same "no single control"
                              // shape as the data-source checkboxes above --
                              // one checkbox per resume, so the shared cap
                              // caption is wired to each directly.
                              aria-describedby="resume-selection-description"
                              checked={resume.selectedForScoring}
                              disabled={disabledByCap || resumeSelectionSaving}
                              onChange={(event) =>
                                toggleResumeSelected(resume.id, event.target.checked)
                              }
                              className="h-4 w-4 rounded border-border"
                            />
                            {isRenaming ? (
                              <>
                                <input
                                  type="text"
                                  // No visible label text to borrow here
                                  // (ticket 6a18ebe): this input replaces
                                  // the resume's own name span in place,
                                  // same row as the Save/Cancel buttons,
                                  // so there is nothing else to wrap it
                                  // in a <label> with -- same reasoning
                                  // as the row's own checkbox aria-label
                                  // above.
                                  aria-label={`New name for ${resume.name}`}
                                  data-testid={`resume-rename-input-${resume.id}`}
                                  value={renameDraft}
                                  onChange={(event) => setRenameDraft(event.target.value)}
                                  // Enter saves, same as the title/city
                                  // ChipInput's own onKeyDown below
                                  // (review fix F5) -- without this, the
                                  // save button's disabled-on-empty check
                                  // was the ONLY path to saveRenameResume's
                                  // own empty-name guard, which made that
                                  // guard dead code; Enter is the first
                                  // thing most people try in a text input.
                                  onKeyDown={(event) => {
                                    if (event.key === "Enter") {
                                      event.preventDefault();
                                      saveRenameResume(resume.id);
                                    }
                                  }}
                                  maxLength={MAX_RESUME_NAME_LENGTH}
                                  className="flex-1 rounded-md border border-border bg-background px-2 py-1 text-sm"
                                />
                                <Button
                                  type="button"
                                  size="sm"
                                  data-testid={`resume-rename-save-${resume.id}`}
                                  onClick={() => saveRenameResume(resume.id)}
                                  disabled={renameSaving || renameDraft.trim() === ""}
                                >
                                  Save
                                </Button>
                                <Button
                                  type="button"
                                  size="sm"
                                  variant="ghost"
                                  data-testid={`resume-rename-cancel-${resume.id}`}
                                  onClick={cancelRenameResume}
                                  disabled={renameSaving}
                                >
                                  Cancel
                                </Button>
                              </>
                            ) : (
                              <>
                                <span className="flex-1" data-testid={`resume-name-${resume.id}`}>
                                  {resume.name}
                                </span>
                                <Button
                                  type="button"
                                  size="sm"
                                  variant="ghost"
                                  data-testid={`resume-rename-button-${resume.id}`}
                                  onClick={() => startRenameResume(resume)}
                                >
                                  Rename
                                </Button>
                              </>
                            )}
                          </li>
                        );
                      })}
                    </ul>
                  )}

                  {renameError && (
                    <p
                      role="alert"
                      data-testid="resume-rename-error"
                      className="mt-2 text-sm text-destructive"
                    >
                      {renameError}
                    </p>
                  )}

                  {/*
                    Cap of 3, enforced in the UI (disabled checkboxes
                    above) AND the server (epic 2876bb5 decision 1) --
                    this is the "visible reason" the ticket requires.
                  */}
                  {atResumeSelectionCap && (
                    <p
                      data-testid="resume-selection-cap-reason"
                      className="mt-3 text-sm text-muted-foreground"
                    >
                      {MAX_SELECTED_RESUMES_FOR_SCORING} of {MAX_SELECTED_RESUMES_FOR_SCORING}{" "}
                      selected — uncheck one to add another.
                    </p>
                  )}

                  {/*
                    Surfaces too_many_selected (a race against another
                    tab/session -- the UI's own disabled state already
                    prevents the ordinary path) rather than swallowing it,
                    per this ticket's explicit instruction.
                  */}
                  {resumeSelectionError && (
                    <p
                      role="alert"
                      data-testid="resume-selection-error"
                      className="mt-3 text-sm text-destructive"
                    >
                      {resumeSelectionError}
                    </p>
                  )}

                  {/*
                    "Add a resume": upload + a REQUIRED name, repeatable
                    without limit (storage is unlimited -- only selection
                    above is capped). Unlike the pre-auth splash upload,
                    blocking on an empty name is fine here -- there is a
                    session and no conversion step to protect.

                    LIVE as of ticket 0c56e1f, which built the POST
                    /resumes this calls. It shipped gated behind a
                    VITE_ADD_RESUME_ENABLED flag (ticket 7dff538, review
                    fix F1) purely because the route did not exist yet, so
                    every real click would have 404'd; that flag, and the
                    isAddResumeEnabled() wrapper that read it, are gone
                    rather than left permanently-true as a trap.
                  */}
                  <div className="mt-6 border-t border-border pt-4">
                    <p className="mb-2 text-sm font-medium">Add a resume</p>
                    {/*
                      THE ONE SHORT LINE SAYING WHY (ticket 87295d9;
                      Nicole's decision and wording on ccec216), shown at
                      BOTH upload surfaces -- this one and SplashPage's
                      dropzone -- from the single shared constant, which
                      apps/api also composes its refusal message from. It
                      names the benefit, not the restriction, and stays one
                      clause: brevity was the condition attached to saying
                      why at all.
                    */}
                    <p
                      data-testid="add-resume-format-hint"
                      className="mb-2 text-sm text-muted-foreground"
                    >
                      {RESUME_FORMAT_HINT}
                    </p>
                    <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
                      {/*
                        Both inputs below use aria-label, not a <label>
                        (ticket 6a18ebe): the visible "Add a resume" text
                        above describes the whole mini-form (name + file
                        + submit), not either field alone, so it can't be
                        wired to just one of them without being wrong for
                        the other.
                      */}
                      <input
                        type="text"
                        aria-label="Resume name"
                        data-testid="add-resume-name-input"
                        value={addResumeName}
                        onChange={(event) => setAddResumeName(event.target.value)}
                        placeholder="Name this resume"
                        maxLength={MAX_RESUME_NAME_LENGTH}
                        className="w-full rounded-md border border-border bg-background px-3 py-2 text-sm sm:w-48"
                      />
                      <input
                        type="file"
                        aria-label="Resume file"
                        data-testid="add-resume-file-input"
                        // .docx only, and legacy .doc dropped with .pdf
                        // (ticket 87295d9) -- .doc yielded neither
                        // suggested titles nor a match score, so offering
                        // it over-promised. A hint only: apps/api enforces
                        // the same policy on POST /resumes itself, which is
                        // what a dragged-in or renamed file meets.
                        accept=".docx"
                        ref={addResumeFileInputRef}
                        onChange={handleAddResumeFileChange}
                        className="text-sm"
                      />
                      <Button
                        type="button"
                        data-testid="add-resume-submit"
                        onClick={handleAddResume}
                        disabled={
                          addResumeSaving || addResumeName.trim() === "" || addResumeFile === null
                        }
                      >
                        {addResumeSaving ? "Adding..." : "Add resume"}
                      </Button>
                    </div>
                    {addResumeError && (
                      <p
                        role="alert"
                        data-testid="add-resume-error"
                        className="mt-2 text-sm text-destructive"
                      >
                        {addResumeError}
                      </p>
                    )}
                  </div>
                </>
              )}
            </CardContent>
          </Card>

          {/*
            Job titles is deliberately the LAST field (design e2887a7): it
            may arrive pre-filled from the user's resume, so it should read
            as "here's what we inferred, clean it up" after everything else
            is set, not lead the form with an auto-filled field. Being last
            also gives the suggestion fetch the whole rest of the form to
            finish in.
          */}
          <Card data-testid="title-card">
            <CardHeader>
              <CardTitle htmlFor="title-chip-input" className="text-xl">
                Job titles
              </CardTitle>
              <CardDescription id="title-description">
                Phrases that qualify a role, e.g. "Staff Engineer". Any match passes.
              </CardDescription>
            </CardHeader>
            <CardContent>
              <ChipInput
                values={titleInclude}
                onChange={handleTitleChange}
                onDraftInput={markTitlesTouched}
                placeholder="Type a title and press Enter"
                testIdPrefix="title"
                // ticket 2d779f4, following 919b07d's pattern: lands on the
                // real focusable <input> inside ChipInput (see its own
                // ariaDescribedBy prop), not on this wrapper component.
                ariaDescribedBy="title-description"
                // ticket b5ab1b8: names the source resume right on the
                // chip itself for any title a later resume's analysis
                // added to an already-curated field -- "these were just
                // added from <resume>", not merely "these are new".
                // Every other ChipInput on this page (cities) omits this
                // prop entirely, so it is completely unaffected.
                chipNote={(value) => {
                  const entry = newlyAddedTitles.find((candidate) => candidate?.title === value);
                  if (!entry) return undefined;
                  const name =
                    typeof entry.fromResumeName === "string"
                      ? entry.fromResumeName
                      : "a resume you just added";
                  return `· just added from ${name}`;
                }}
              />
              {suggestionsLoading && (
                <output
                  data-testid="title-suggestions-loading"
                  className="mt-3 block text-sm text-muted-foreground"
                >
                  Looking at your resume for title ideas...
                </output>
              )}
              {prefilled && (
                <p
                  data-testid="title-suggestions-note"
                  className="mt-3 text-sm text-muted-foreground"
                >
                  Started from your resume. Remove anything that doesn't fit, or add your own.
                </p>
              )}
            </CardContent>
          </Card>

          <div className="flex flex-col gap-2">
            <div className="flex items-center gap-3">
              <Button
                data-testid="save-preferences-button"
                onClick={handleSave}
                // Review fix 2 on ticket 575d166: also disabled while the
                // minimum-salary field has a visible error -- see
                // handleSave's own guard above for why this can't be the
                // only gate. `suggestionsLoading` is ticket 4c74773: while
                // a resume analysis is in flight and its title suggestions
                // haven't rendered yet, saving redirects straight to the
                // dashboard (ticket 95b350a) and the user would never see
                // them. `suggestionsLoading` ALREADY resolves to false the
                // moment any of the "never permanently stuck" conditions
                // the ticket requires are met -- suggestions arriving
                // (titleInclude becomes non-empty, via the pre-fill
                // effect), the fetch failing (the suggestions effect
                // treats a failure as `setSuggestedTitles([])`, same as a
                // real empty answer), the retry window exhausting (same
                // `setSuggestedTitles([])` path once the schedule runs
                // out), or no analysis ever being in flight (`configured`
                // true, or titleInclude already non-empty on load) -- so
                // gating on it directly, rather than inventing a second
                // flag, can't drift out of sync with those cases. Ticket
                // 5d018d4 extends it to an analysis started by a resume
                // added on THIS page -- which, with chips already in the
                // field, the original condition could never gate for --
                // and does so by widening that same flag rather than
                // adding the second flag this comment warns about; see
                // `suggestionsLoading`'s own comment for why that is what
                // keeps the never-stuck property intact.
                disabled={
                  saveState === "saving" || minAnnualSalaryError !== null || suggestionsLoading
                }
                aria-describedby={
                  suggestionsLoading ? "save-preferences-pending-reason" : undefined
                }
              >
                {/*
                  Spinner (ticket 1251388): Nicole liked the text-only gate
                  from 4c74773 but asked for motion too -- her own gate held
                  ~13s (an 11.9s analysis plus a 1.2s poll), long enough that
                  static text alone didn't read as clearly as a wait. This
                  is presentation only; the gate's logic, timing and
                  backstop are untouched.

                  This OUTER span is rendered unconditionally -- its h-4 w-4
                  plus mr-2 is reserved space, present whether or not
                  `suggestionsLoading` is true. That is what keeps the
                  button's width constant across the gate flipping: only
                  the INNER circle (the actual visible/animated spinner)
                  mounts and unmounts, inside a slot that never changes
                  size. Reserving the slot unconditionally, rather than
                  only widening the button while gated, is what the ticket
                  means by "must not change size when the spinner appears
                  or disappears" -- there is no transition to get wrong
                  because there is nothing to resize.

                  The inner circle is gated on `suggestionsLoading` itself
                  -- the SAME flag that disables the button two props up --
                  not a separate piece of state. That flag's own comment
                  above documents why it can never stay true once the gate
                  has actually released (titles arriving, the analysis
                  failing, the retry schedule exhausting, or the
                  wall-clock backstop firing all funnel through the same
                  `suggestedTitles !== null` exit): a spinner driven by
                  anything else could keep turning on a re-enabled button,
                  which is exactly the failure mode called out in the
                  ticket.
                */}
                <span
                  aria-hidden="true"
                  className="mr-2 inline-flex h-4 w-4 shrink-0 items-center justify-center"
                >
                  {suggestionsLoading && (
                    <span
                      data-testid="save-preferences-spinner"
                      // motion-reduce:animate-none is Tailwind's built-in
                      // `@media (prefers-reduced-motion: reduce)` variant
                      // (no config needed, enabled by default) -- it wins
                      // over animate-spin for anyone who has asked their
                      // OS/browser for less motion, while the pending-reason
                      // paragraph below (which explains the state, per the
                      // ticket) still applies either way.
                      className="h-4 w-4 animate-spin rounded-full border-2 border-current border-t-transparent motion-reduce:animate-none"
                    />
                  )}
                </span>
                {saveState === "saving" ? "Saving..." : "Save search preferences"}
                <span
                  aria-hidden="true"
                  className="ml-2 inline-flex h-4 w-4 shrink-0 items-center justify-center"
                />
              </Button>
              <output data-testid="save-preferences-status" aria-live="polite" className="text-sm">
                {saveState === "error" && "Something went wrong. Mind trying again?"}
              </output>
            </div>
            {suggestionsLoading && (
              // The visible reason ticket 4c74773 requires -- a silently
              // greyed-out button is what made the slow analysis read as
              // broken rather than as a short, explained wait. `id` is
              // only ever rendered while this is true, matching the
              // aria-describedby target above, so the reference is never
              // dangling (same pattern as minAnnualSalaryError's
              // "min-annual-salary-error" above).
              <p
                id="save-preferences-pending-reason"
                data-testid="save-preferences-pending-reason"
                className="text-sm text-muted-foreground"
              >
                Finding title suggestions from your resume, usually about 10 seconds — Save turns on
                once they're ready (or if nothing comes back).
              </p>
            )}
          </div>
        </div>
      </div>
    </main>
  );
}

interface ChipInputProps {
  values: string[];
  onChange: (values: string[]) => void;
  /** Called whenever the user types into the draft input (before any chip is committed). */
  onDraftInput?: () => void;
  placeholder: string;
  testIdPrefix: string;
  /**
   * id of an element describing this field (e.g. a validation message),
   * wired to the draft input's aria-describedby (ticket 6a18ebe). Omitted
   * entirely -- not just left undefined on the DOM node -- when there is
   * nothing to describe it with right now.
   */
  ariaDescribedBy?: string;
  /**
   * Optional per-chip attribution text (ticket b5ab1b8) -- called with
   * each chip's own value; a non-empty return renders inline next to
   * that chip, naming where it came from. Returning `undefined`/`null`
   * (the default when this prop is omitted entirely) renders nothing
   * extra, which is every OTHER caller's behavior today: the city
   * ChipInput never passes this, so city chips are completely
   * unaffected. Used by the title field to mark a later resume's
   * auto-added titles -- see PreferencesPage's `newlyAddedTitles`.
   */
  chipNote?: (value: string) => string | null | undefined;
}

/**
 * A tag-style "type, press Enter, get a chip" input, shared by the title
 * and city fields. Duplicate entries (after trimming) are silently
 * ignored rather than added twice -- there's no useful meaning to the
 * same phrase appearing in the list two different ways. The API also
 * dedupes server-side on save (apps/api/src/preferences/routes.ts), so
 * this is belt-and-suspenders, not the only place it happens -- a value
 * loaded straight from a GET response is never re-validated here.
 */
export function ChipInput({
  values,
  onChange,
  onDraftInput,
  placeholder,
  testIdPrefix,
  ariaDescribedBy,
  chipNote,
}: ChipInputProps) {
  const [draft, setDraft] = useState("");

  function commitDraft() {
    const trimmed = draft.trim();
    if (trimmed === "") return;
    if (!values.includes(trimmed)) {
      onChange([...values, trimmed]);
    }
    setDraft("");
  }

  function handleKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    // Enter only -- NOT comma. This input is also used for city names
    // ("Portland, OR"), and a comma trigger would split a single,
    // perfectly normal chip into two ("Portland" + "OR") the instant the
    // user typed it (review finding on ticket 6fd665c's first round).
    // Titles could in principle want a comma-separated-list shortcut, but
    // sharing one input behavior for both fields is worth more than that
    // convenience, and cities must never split on comma.
    if (event.key === "Enter") {
      event.preventDefault();
      commitDraft();
    }
  }

  function removeValue(value: string) {
    onChange(values.filter((entry) => entry !== value));
  }

  return (
    <div>
      <input
        type="text"
        id={`${testIdPrefix}-chip-input`}
        data-testid={`${testIdPrefix}-chip-input`}
        value={draft}
        onChange={(event) => {
          setDraft(event.target.value);
          onDraftInput?.();
        }}
        onKeyDown={handleKeyDown}
        onBlur={commitDraft}
        placeholder={placeholder}
        aria-describedby={ariaDescribedBy}
        className="w-full rounded-md border border-border bg-background px-3 py-2 text-sm focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
      />
      {values.length > 0 && (
        <div className="mt-3 flex flex-wrap gap-2" data-testid={`${testIdPrefix}-chip-list`}>
          {values.map((value) => {
            const note = chipNote?.(value);
            return (
              // Keyed on the value alone: biome's array-index-key rule
              // rightly objects to index-based keys, and it's correct
              // here because duplicates genuinely cannot reach this list
              // anymore -- this component already refuses to add one
              // locally (commitDraft above), and the API dedupes
              // server-side before storing (apps/api/src/preferences/
              // routes.ts), so a value loaded from GET can't contain one
              // either. If either of those guarantees is ever removed,
              // this key needs revisiting too (a key collision here means
              // removing one duplicate chip removes both -- the review
              // finding this component used to guard against with an
              // index).
              <Badge key={value} className="gap-1 pr-1" data-testid={`${testIdPrefix}-chip`}>
                {value}
                {/*
                  ticket b5ab1b8: a separate child node, deliberately
                  AFTER the plain `{value}` text above rather than
                  concatenated into it -- existing tests (and any future
                  one) that read a chip's own text via its FIRST child
                  node still see exactly the title, nothing appended.
                */}
                {note != null && note !== "" && (
                  <span
                    data-testid={`${testIdPrefix}-chip-note`}
                    className="text-[11px] font-normal text-muted-foreground"
                  >
                    {note}
                  </span>
                )}
                <button
                  type="button"
                  aria-label={`Remove ${value}`}
                  onClick={() => removeValue(value)}
                  className="ml-1 rounded-full px-1 hover:bg-background/50"
                >
                  &times;
                </button>
              </Badge>
            );
          })}
        </div>
      )}
    </div>
  );
}
