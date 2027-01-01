import type {
  ApplicationJobDescriptionResponse,
  ApplicationPreferences,
  ApplicationPreferencesNudgeDismissedResponse,
  ApplicationPreferencesResponse,
  ApplicationStatus,
  ApplicationStatusEventResponse,
  ApplyBotAbandonResponse,
  ApplyBotAnswerInput,
  ApplyBotAnswerQuestionsResponse,
  ApplyBotHeldSessionResponse,
  ApplyBotHeldSessionSubmitResponse,
  ApplyBotQueueStatusResponse,
  ApplyBotResumeResponse,
  DataSourceId,
  EmailImportApproveCreatedResponse,
  EmailImportApprovedApplicationResponse,
  EmailImportDismissResponse,
  EmailImportPendingCountResponse,
  EmailImportScanResponse,
  EmailStatusUpdateAlreadyAppliedResponse,
  EmailStatusUpdateAppliedResponse,
  EnqueueApplyBotJobResponse,
  ListApplicationsResponse,
  ListApplyBotPausedJobsResponse,
  ListResumesResponse,
  MatchScoreComponents,
  OnboardingResumeNameResponse,
  PostingClickSurface,
  ResumeSummaryResponse,
  SearchPreferencesResponse,
  SearchStatusResponse,
  SuggestedTitlesResponse,
  VoluntaryDisclosures,
} from "@friendly-job-finder/shared";

// apps/api is a separate origin in dev (see docker-compose.yml / vite.config.ts
// -- 3000 vs 5173), and apps/api has no CORS plugin, so an absolute
// cross-origin fetch from here would be silently blocked by the browser
// (the server responds 200, but with no Access-Control-Allow-Origin header,
// so the browser never hands the response to JS -- fetch just rejects).
// "/api" is relative, so it stays same-origin against whatever page served
// this JS: in dev, vite.config.ts proxies "/api" -> http://localhost:3000;
// in production, the deploy is expected to front both apps behind one
// reverse proxy (or terminate at a gateway that sets real CORS) under the
// same "/api" convention -- VITE_API_BASE_URL exists only to override that
// for an environment that isn't shaped that way yet.
//
// NOTE: this is still only unit-tested with fetch mocked at this exact
// boundary -- see SplashPage.test.tsx. A real end-to-end check (actual Vite
// dev server + actual apps/api + a real browser or fetch client hitting
// the proxy) is not covered by the test suite; worth a follow-up
// integration-test ticket once there's infra for standing up both dev
// servers in CI.
const API_BASE_URL = import.meta.env.VITE_API_BASE_URL ?? "/api";

/**
 * Builds the `signal` to pass as `fetch`'s own `signal` option when a
 * caller wants THIS request to fail after `timeoutMs` rather than hang
 * forever, via the native `AbortSignal.timeout` (Node 18+/every evergreen
 * browser this app already targets -- no polyfill). Returns `undefined`
 * when `timeoutMs` is omitted, so every existing call in this module that
 * doesn't pass one is byte-for-byte unchanged (ticket aea524a: before
 * this, NOTHING in this module carried any signal except `uploadResume`,
 * so a hung response anywhere left its caller's `await` suspended for as
 * long as the request took -- for DashboardPage's two unattended poll
 * loops, that meant the rest of the mount's lifetime; see
 * `listApplications`'s and `getSearchStatus`'s own doc comments below).
 *
 * Deliberately NOT the same shape as `uploadResume`'s own `signal?:
 * AbortSignal` parameter further down, even though both ultimately become
 * `fetch`'s `signal`. `uploadResume`'s signal is CALLER-OWNED: SplashPage
 * creates and holds an `AbortController` so it can cancel one SPECIFIC,
 * previous upload the moment a newer file is picked -- the cancellation
 * trigger is a caller event, not a duration, and the caller is the only
 * one who knows when that event happens. Nothing calling `listApplications`
 * or `getSearchStatus` has an equivalent event to cancel on; what those
 * callers need is "fail this call by Nms, whatever that means for the
 * data it returns", which is a callee-side policy, not a caller-owned
 * cancellation handle. Routing that through a second `signal?: AbortSignal`
 * parameter would work too, but would make every call site build its own
 * `AbortController`/timer pair for a mechanical "fail by Nms" policy that
 * is otherwise identical at every call site that uses it -- a plain
 * duration is less code and harder to get wrong.
 *
 * Intentionally NOT applied as a default inside `listApplications`/
 * `getSearchStatus` themselves (i.e. `timeoutMs` is optional, not required
 * with a baked-in fallback) -- see those functions' own doc comments and
 * DashboardPage's `REQUEST_TIMEOUT_MS` for why this is opt-in per call
 * site rather than a blanket policy for every request either function
 * could ever be asked to make.
 */
function timeoutSignal(timeoutMs?: number): AbortSignal | undefined {
  return timeoutMs === undefined ? undefined : AbortSignal.timeout(timeoutMs);
}

export interface UploadResumeResult {
  ok: boolean;
  status: number;
  /**
   * The server's own explanation when it REFUSED the file (ticket
   * 87295d9) -- present only for a 400 carrying a `message`, which today
   * means one of the upload door's refusals: not a .docx, an empty file,
   * no `resume` part. Undefined for every other failure (a 500, a 413, a
   * network error), where the caller's own generic copy is the honest
   * thing to show.
   *
   * It exists because the splash page is the app's PRE-AUTH surface: a
   * brand-new visitor who drags in a PDF gets refused, and "Something went
   * wrong. Mind trying again?" would be both wrong (nothing went wrong)
   * and useless (retrying the same PDF can never work). Same posture, and
   * the same readBadRequestMessage helper, as addResume and
   * updateOnboardingResumeName below already use.
   */
  message?: string;
}

/**
 * Where the "Sign in with Google" button points: apps/api's
 * GET /auth/google, which sets the OAuth state/PKCE cookies and redirects
 * on to Google's consent screen.
 *
 * A URL rather than a fetch() helper, on purpose. Sign-in is a top-level
 * BROWSER NAVIGATION -- the user has to actually leave this origin for
 * accounts.google.com and come back -- so it belongs in an <a href>, not in
 * JavaScript. Fetching it would follow the redirect inside the page and
 * achieve nothing.
 *
 * Built on the same relative API_BASE_URL as every other call here, so the
 * cookies apps/api sets on the way out (and the session cookie it sets on
 * the way back) are first-party on the origin serving this page. An
 * absolute cross-origin URL would make them third-party and silently
 * useless -- see the module comment above.
 */
export function googleSignInUrl(): string {
  return `${API_BASE_URL}/auth/google`;
}

export type DisconnectGmailResult =
  | { ok: true; revokedAtGoogle: boolean }
  | { ok: false; status: number };

/**
 * Disconnects Gmail: apps/api revokes the grant at Google and forgets the
 * stored tokens. The session deliberately survives (see the route's comment
 * in apps/api/src/auth/routes.ts) -- the user stays signed in, looking at
 * their own data, with tracking paused until they reconnect.
 *
 * `revokedAtGoogle: false` on a successful call means the tokens are gone
 * from this app but Google did not confirm the revocation, so whatever UI
 * calls this has to tell the user to finish the job at
 * https://myaccount.google.com/permissions rather than report a clean
 * disconnect.
 *
 * NOTE: nothing in apps/web calls this yet. The only signed-in page is the
 * dashboard, which the ticket that added this flow was explicitly not
 * allowed to change, so the button that belongs here is a follow-up
 * ticket. The function exists so that ticket is UI work only.
 *
 * Same never-rejects, discriminated-result contract as listApplications.
 */
export async function disconnectGmail(): Promise<DisconnectGmailResult> {
  let response: Response;
  try {
    response = await fetch(`${API_BASE_URL}/auth/google/disconnect`, { method: "POST" });
  } catch {
    return { ok: false, status: 0 };
  }

  if (!response.ok) {
    return { ok: false, status: response.status };
  }

  try {
    const data = (await response.json()) as { revokedAtGoogle?: boolean };
    return { ok: true, revokedAtGoogle: data?.revokedAtGoogle === true };
  } catch {
    return { ok: false, status: 0 };
  }
}

export type ListApplicationsResult =
  | { ok: true; data: ListApplicationsResponse }
  | { ok: false; status: number };

/**
 * Fetches the signed-in user's applications from GET /applications.
 *
 * Deliberately returns the raw status on failure rather than throwing: the
 * failures DashboardPage actually has to distinguish are 401 ("not signed
 * in") and 403 ("signed in, but no resume on file yet" -- ticket 95e99a7's
 * dashboard gate) from anything else ("something broke" -- show an error).
 * Both 401 and 403 redirect to "/", the one place onboarding (sign-in,
 * resume upload) happens; a discriminated result makes all three callable
 * without try/catch at the call site.
 *
 * This function never rejects. Two distinct things can go wrong besides an
 * HTTP error status, and both are caught here rather than left to crash the
 * caller:
 *
 *  1. fetch() itself can reject -- offline, DNS failure, a CORS block --
 *     with no Response and so no status to report.
 *  2. response.json() can reject even on a 200: an empty body, or a
 *     misconfigured reverse proxy / gateway returning an HTML error page
 *     with a 200 status (not hypothetical -- this is exactly the shape of
 *     failure a misrouted proxy produces).
 *
 * Both are reported back as `{ ok: false, status: 0 }` -- 0 is not a real
 * HTTP status (browsers already use it for network-level failures, e.g.
 * TypeError: Failed to fetch), so it can never be confused with a real 401
 * or 403 and always falls into DashboardPage's generic "something went
 * wrong" branch rather than its onboarding redirect.
 *
 * Cookies ride along for free: this is a same-origin request (through the
 * "/api" proxy, same as uploadResume above), and fetch's default credentials
 * mode already sends same-origin cookies -- no explicit `credentials`
 * option needed.
 *
 * Requests `limit=1000` explicitly rather than taking the endpoint's
 * DEFAULT_LIMIT (20): the dashboard's status summary, filter pills and
 * search all operate over whatever this call returns, so a partial page
 * would silently hide applications from all three instead of just from an
 * unfetched "next page" -- there is no pagination UI to get the rest.
 * 1000 matches GET /applications' own MAX_LIMIT ceiling (see
 * apps/api/src/applications/routes.ts), which is itself sized to cover a
 * real single-person total with headroom, not just today's count.
 *
 * `options.timeoutMs` (ticket aea524a; extended to the mount-time caller
 * by ticket bb983f4): optional, and OFF by default -- omitting it
 * reproduces this function's exact pre-aea524a behavior (no signal, no
 * timeout, a hung response suspends the caller's `await` indefinitely).
 * DashboardPage now passes `REQUEST_TIMEOUT_MS` (see that constant's own
 * doc comment for the value and the full history) at every call site:
 * `refetchApplications` backs the page's two unattended poll loops
 * (`pollSearchStatus`'s mid-run/completion refetches and
 * `pollOutstandingScores`'s own refetch) -- a hung response there used to
 * leave whichever loop was awaiting it suspended for the rest of the
 * mount's lifetime, `finally` never ran, the loop's single-flight ref
 * never cleared, nothing short of a reload started a new one (aea524a).
 * `loadApplications`'s mount-time, one-shot call held no such ref to
 * wedge, so it was deliberately left out of that ticket's scope, but a
 * hang there still cost a permanently stuck "Loading your dashboard..."
 * screen with no error and no way forward -- which is exactly what
 * bb983f4 closes by passing this here too, turning a hang into the same
 * `{ ok: false, status: 0 }` result every other failure already produces.
 */
export async function listApplications(options?: {
  timeoutMs?: number;
}): Promise<ListApplicationsResult> {
  let response: Response;
  try {
    response = await fetch(`${API_BASE_URL}/applications?limit=1000`, {
      signal: timeoutSignal(options?.timeoutMs),
    });
  } catch {
    return { ok: false, status: 0 };
  }

  if (!response.ok) {
    return { ok: false, status: response.status };
  }

  try {
    const data = (await response.json()) as ListApplicationsResponse;
    return { ok: true, data };
  } catch {
    return { ok: false, status: 0 };
  }
}

export type MarkNotInterestedResult =
  | { ok: true; data: ApplicationStatusEventResponse }
  | { ok: false; status: number };

/**
 * Marks one application 'not_interested' via POST
 * /applications/:id/not-interested (ticket f1c6cc0) -- apps/api restricts
 * this to applications currently "backlog" or "needs_action" and 409s
 * (ineligible_status) for any other current status, 404s
 * (application_not_found) for an id that doesn't exist or isn't this
 * user's. DashboardPage's ApplicationRow only ever renders the "Not
 * interested" button that calls this for a row it has already confirmed
 * is eligible, so those 4xx branches are defense-in-depth here, not the
 * expected path -- they still just surface as `{ ok: false, status }`
 * like every other failure this module reports.
 *
 * Same never-rejects, discriminated-result contract as the other calls in
 * this module -- see listApplications's comment for the two distinct
 * failure modes (fetch itself rejecting; a response body that isn't valid
 * JSON) both folded into `{ ok: false, status: 0 }`.
 */
export async function markNotInterested(applicationId: string): Promise<MarkNotInterestedResult> {
  let response: Response;
  try {
    response = await fetch(
      `${API_BASE_URL}/applications/${encodeURIComponent(applicationId)}/not-interested`,
      { method: "POST" },
    );
  } catch {
    return { ok: false, status: 0 };
  }

  if (!response.ok) {
    return { ok: false, status: response.status };
  }

  try {
    const data = (await response.json()) as ApplicationStatusEventResponse;
    return { ok: true, data };
  } catch {
    return { ok: false, status: 0 };
  }
}

/**
 * Records one click on an application's posting link via POST
 * /applications/:id/posting-clicks (ticket 2533436, Part 1 of "did the
 * user apply through us?"). DashboardPage's "Open job page" link
 * (`<a>` on `application.jobUrl`) fires this from its own `onClick`,
 * ALONGSIDE the real navigation, never instead of it.
 *
 * NEVER AWAIT THIS FROM A CLICK HANDLER, and never add a retry, a queue,
 * or a `.then` that does anything observable -- that is the whole point.
 * The ticket's own acceptance criteria: losing a click to a failed request
 * is accepted, and the posting link must keep behaving exactly like a
 * plain external link (opening in a new tab, copying the link address)
 * whether or not this settles, or at all. So unlike every other call in
 * this module, this one swallows EVERY failure silently and returns
 * `void` -- there is no result for a caller to branch on, on purpose,
 * because a caller that branches on it is a caller tempted to act on it.
 *
 * Takes no posting URL: apps/api reads the application's own stored
 * job_url when it records the click, so there is nothing here to get
 * wrong by sending a stale or tampered one.
 */
export async function recordPostingClick(
  applicationId: string,
  surface: PostingClickSurface,
): Promise<void> {
  try {
    await fetch(
      `${API_BASE_URL}/applications/${encodeURIComponent(applicationId)}/posting-clicks`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ surface }),
      },
    );
  } catch {
    // A rejected fetch (offline, DNS, the API being down) is exactly the
    // "losing a click to a failed request is acceptable" case the ticket
    // names -- deliberately not surfaced, not retried, not queued. A
    // non-2xx response is not even inspected here (no `response.ok`
    // check): the caller already navigated by the time this settles, and
    // there is nothing it would do differently for a 404 versus a 500.
  }
}

export type DeleteApplicationResult = { ok: true } | { ok: false; status: number };

/**
 * Deletes one application via DELETE /applications/:id (ticket 945e806).
 * FINAL -- there is no undo, on either side of the wire.
 *
 * NO BODY IS READ, not even on success: the route answers 204 with nothing,
 * which is the honest answer for a resource that no longer exists. So unlike
 * every other call in this module there is no `data`, and `ok: true` is the
 * whole of the good news -- the caller removes the row from its own list
 * rather than reconciling against a response.
 *
 * apps/api answers 404 (application_not_found) for an id that does not exist
 * OR belongs to another account -- deliberately indistinguishable -- and 400
 * (invalid_id) for an id that is not a uuid. DashboardPage only ever calls
 * this for a row it is currently rendering, so both are defense-in-depth
 * here, not the expected path; they surface as `{ ok: false, status }` like
 * every other failure this module reports.
 *
 * Same never-rejects, discriminated-result contract as the rest of the module
 * -- see listApplications's comment for why a rejected fetch becomes
 * `{ ok: false, status: 0 }`.
 */
export async function deleteApplication(applicationId: string): Promise<DeleteApplicationResult> {
  let response: Response;
  try {
    response = await fetch(`${API_BASE_URL}/applications/${encodeURIComponent(applicationId)}`, {
      method: "DELETE",
    });
  } catch {
    return { ok: false, status: 0 };
  }

  if (!response.ok) {
    return { ok: false, status: response.status };
  }
  return { ok: true };
}

export interface SessionUser {
  id: string;
  email: string;
}

/** Whether the signed-in user's Google grant can actually read their mail. */
export interface SessionGmail {
  connected: boolean;
  /**
   * Reported separately from `connected` because they genuinely differ:
   * Google's consent screen lets a user untick individual permissions, so
   * someone can sign in (identity granted) while withholding
   * gmail.readonly -- connected, but unable to read anything.
   */
  readonlyGranted: boolean;
}

/** The shape GET /auth/session's 200 body actually has (see apps/api/src/auth/routes.ts). */
export interface SessionData {
  user: SessionUser;
  gmail?: SessionGmail;
  /**
   * Whether this user has any resume linked yet (apps/api's
   * userHasResume). Added for ticket b2c6b89 so SplashPage can run the
   * same onboarding decision tree as the Google OAuth callback for a
   * signed-in user who lands on "/" directly.
   */
  hasResume?: boolean;
  /**
   * Whether this user has EVER saved a search_preferences row --
   * apps/api's `findSearchPreferences(userId) !== null`, which is
   * deliberately not the same thing as "has non-empty preferences" (see
   * that query's own doc comment). Also added for ticket b2c6b89.
   */
  preferencesConfigured?: boolean;
}

export type GetSessionResult = { ok: true; data: SessionData } | { ok: false; status: number };

/**
 * Fetches the signed-in user's own identity from GET /auth/session --
 * `{ user: { id, email }, gmail: { connected, readonlyGranted }, hasResume,
 * preferencesConfigured }` on success (see apps/api/src/auth/routes.ts).
 * Used by DashboardPage purely to derive a display name for the greeting
 * (it is NOT this app's auth gate -- see the module comment on
 * DashboardPage.tsx for why GET /applications' own 401 already serves that
 * role) and by SplashPage to decide whether a signed-in visitor should be
 * sent on to "/dashboard" or "/preferences" instead of seeing onboarding
 * again (ticket b2c6b89).
 *
 * Same never-rejects, discriminated-result contract as listApplications
 * above, for the same two reasons (fetch itself can reject; a 200 can still
 * carry a body that isn't valid JSON) -- see its comment for the detail.
 * Both map to `{ ok: false, status: 0 }`.
 */
export async function getSession(): Promise<GetSessionResult> {
  let response: Response;
  try {
    response = await fetch(`${API_BASE_URL}/auth/session`);
  } catch {
    return { ok: false, status: 0 };
  }

  if (!response.ok) {
    return { ok: false, status: response.status };
  }

  try {
    const data = (await response.json()) as SessionData;
    return { ok: true, data };
  } catch {
    return { ok: false, status: 0 };
  }
}

export type GetPreferencesResult =
  | { ok: true; data: SearchPreferencesResponse }
  | { ok: false; status: number };

/**
 * Fetches the signed-in user's current search preferences from
 * GET /preferences (apps/api/src/preferences/routes.ts). Returns
 * all-empty defaults (never a 404) for a user who has never saved any.
 *
 * Same never-rejects, discriminated-result contract as listApplications/
 * getSession above, for the same two reasons (fetch itself can reject; a
 * 200 can still carry a body that isn't valid JSON) -- see listApplications'
 * comment for the detail. Both map to `{ ok: false, status: 0 }`.
 */
export async function getPreferences(): Promise<GetPreferencesResult> {
  let response: Response;
  try {
    response = await fetch(`${API_BASE_URL}/preferences`);
  } catch {
    return { ok: false, status: 0 };
  }

  if (!response.ok) {
    return { ok: false, status: response.status };
  }

  try {
    const data = (await response.json()) as SearchPreferencesResponse;
    return { ok: true, data };
  } catch {
    return { ok: false, status: 0 };
  }
}

export type GetSuggestedTitlesResult =
  | { ok: true; data: SuggestedTitlesResponse }
  | { ok: false; status: number };

/**
 * Fetches job titles inferred from the signed-in user's resume, from GET
 * /preferences/suggested-titles (ticket c025609). The server answers
 * immediately with whatever analysis has stored so far -- often `[]`.
 *
 * Same never-rejects, discriminated-result contract as getPreferences.
 * Additionally, a 200 whose body is not `{ suggestedTitles: string[] }`
 * is reported as a failure rather than trusted: these values become title
 * chips, so a malformed entry must not reach the page.
 */
export async function getSuggestedTitles(): Promise<GetSuggestedTitlesResult> {
  let response: Response;
  try {
    response = await fetch(`${API_BASE_URL}/preferences/suggested-titles`);
  } catch {
    return { ok: false, status: 0 };
  }

  if (!response.ok) {
    return { ok: false, status: response.status };
  }

  try {
    const data = (await response.json()) as Partial<SuggestedTitlesResponse> | null;
    const titles = data?.suggestedTitles;
    if (!Array.isArray(titles) || !titles.every((title) => typeof title === "string")) {
      return { ok: false, status: 0 };
    }
    // Only a literal `true` keeps the page re-fetching; anything else
    // (missing, malformed) is read as "final", which errs toward asking
    // less, never more.
    return { ok: true, data: { suggestedTitles: titles, pending: data?.pending === true } };
  } catch {
    return { ok: false, status: 0 };
  }
}

export interface SavePreferencesInput {
  titleInclude: string[];
  nearLocations: string[];
  remoteOk: boolean;
  /**
   * Opt-in "include nearby cities" (ticket eb99ac9, epic d62da24). Required,
   * like every other field here -- see this function's own comment: PUT
   * /preferences now rejects a request that omits it (apps/api/src/
   * preferences/routes.ts's parseExpandNearbyCities, tightened back to
   * required by this same ticket now that PreferencesPage always sends it).
   */
  expandNearbyCities: boolean;
  dataSources: DataSourceId[];
  /**
   * Minimum-salary threshold, whole US dollars per year, or `null` for "no
   * minimum set" (ticket addb227, epic 550f649's child 3). Required, for
   * the same "send the complete desired state" reason as every other field
   * here -- see this interface's and savePreferences' own comments:
   * PreferencesPage.tsx's handleSave must include this on EVERY save, read
   * from its already-loaded preferences state, even a save triggered by
   * editing an unrelated field (e.g. cities). Omitting it would silently
   * overwrite a saved minimum with null, since PUT /preferences has no
   * partial-update variant.
   */
  minAnnualSalaryUsd: number | null;
}

export type SavePreferencesResult =
  | { ok: true; data: SearchPreferencesResponse }
  | { ok: false; status: number };

/**
 * Saves the signed-in user's search preferences via PUT /preferences --
 * always sends the COMPLETE desired state (all 6 fields), matching the
 * route's "overwrite in full" contract (see
 * apps/api/src/db/queries.ts's upsertSearchPreferences): there is no
 * partial-update variant of this call, and PreferencesPage must not try
 * to invent one by omitting a field it hasn't touched.
 *
 * Same never-rejects, discriminated-result contract as the other calls in
 * this module.
 */
export async function savePreferences(input: SavePreferencesInput): Promise<SavePreferencesResult> {
  let response: Response;
  try {
    response = await fetch(`${API_BASE_URL}/preferences`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(input),
    });
  } catch {
    return { ok: false, status: 0 };
  }

  if (!response.ok) {
    return { ok: false, status: response.status };
  }

  try {
    const data = (await response.json()) as SearchPreferencesResponse;
    return { ok: true, data };
  } catch {
    return { ok: false, status: 0 };
  }
}

// --------------------------------------------------------------------------
// Live search execution (ticket 8d8d3d1, epic c8d2314) -- the client for
// apps/api/src/search/routes.ts's POST /search/run and GET /search/status,
// consumed by DashboardPage's "Run search now" button and status display.
// Same never-rejects, discriminated-result contract as every other call in
// this module.
// --------------------------------------------------------------------------

export type RunSearchNowResult =
  | { ok: true }
  | {
      ok: false;
      status: number;
      /**
       * True on a 409 (search_already_running): someone -- this tab's own
       * button being clicked twice shouldn't normally reach the server at
       * all, since DashboardPage disables it immediately on click, but
       * another tab/session for the same account genuinely can -- already
       * has a run going for this user. DashboardPage treats this as "a
       * search is in flight" (starts polling) rather than as a trigger
       * failure to show an error for.
       */
      alreadyRunning: boolean;
    };

/**
 * Triggers a search run via POST /search/run. Fire-and-forget on the
 * server side (see apps/api/src/search/routes.ts's doc comment): this
 * resolves as soon as the 202 (or 409) response arrives, long before the
 * run itself finishes. The caller polls getSearchStatus() to learn when
 * it's done.
 *
 * Deliberately does not read the 202 body (`{ started: true }`) -- nothing
 * in apps/web needs it, the response code alone is the signal.
 */
export async function runSearchNow(): Promise<RunSearchNowResult> {
  let response: Response;
  try {
    response = await fetch(`${API_BASE_URL}/search/run`, { method: "POST" });
  } catch {
    return { ok: false, status: 0, alreadyRunning: false };
  }

  if (!response.ok) {
    return { ok: false, status: response.status, alreadyRunning: response.status === 409 };
  }

  return { ok: true };
}

export type GetSearchStatusResult =
  | { ok: true; data: SearchStatusResponse }
  | { ok: false; status: number };

/**
 * Fetches GET /search/status: whether a search is running right now for
 * the signed-in user, plus their most recent completed run's summary.
 * Never 404s (see apps/api/src/search/routes.ts) -- `lastRun` is simply
 * `null` for a user who has never completed a run.
 *
 * Same never-rejects, discriminated-result contract as the other calls in
 * this module.
 *
 * `options.timeoutMs` (ticket aea524a; extended to the mount-time caller
 * by ticket bb983f4): same opt-in, off-by-default mechanism as
 * `listApplications` above -- see that function's doc comment for the
 * full reasoning and history, and `timeoutSignal`'s for the mechanism
 * itself. DashboardPage's `pollSearchStatus` loop and its mount-time,
 * one-shot `loadSearchStatus` call both pass `REQUEST_TIMEOUT_MS` now,
 * for the same two reasons `listApplications`'s two callers do.
 */
export async function getSearchStatus(options?: {
  timeoutMs?: number;
}): Promise<GetSearchStatusResult> {
  let response: Response;
  try {
    response = await fetch(`${API_BASE_URL}/search/status`, {
      signal: timeoutSignal(options?.timeoutMs),
    });
  } catch {
    return { ok: false, status: 0 };
  }

  if (!response.ok) {
    return { ok: false, status: response.status };
  }

  try {
    const data = (await response.json()) as SearchStatusResponse;
    return { ok: true, data };
  } catch {
    return { ok: false, status: 0 };
  }
}

// --------------------------------------------------------------------------
// Application preferences (ticket f92db7c, epic c02e645) -- the client for
// apps/api/src/application-preferences/routes.ts. Two independent
// resources: the main preferences and, in their own table, the voluntary
// disclosures (race, gender, veteran, disability, pronouns).
//
// Same never-rejects, discriminated-result contract as every other call in
// this module (see listApplications for the two failure modes folded into
// `status: 0`). The save calls additionally surface the API's `field` on a
// 400 (`{ error: "invalid_body", message, field }`), so the page can say
// WHICH field was rejected on a 33-field form instead of a bare "something
// went wrong".
// --------------------------------------------------------------------------

export type ApiFailure = { ok: false; status: number; field?: string };

async function readFailure(response: Response): Promise<ApiFailure> {
  if (response.status !== 400) return { ok: false, status: response.status };
  try {
    const body = (await response.json()) as { field?: unknown } | null;
    return typeof body?.field === "string"
      ? { ok: false, status: 400, field: body.field }
      : { ok: false, status: 400 };
  } catch {
    return { ok: false, status: 400 };
  }
}

async function requestJson<T>(
  path: string,
  init?: RequestInit,
): Promise<{ ok: true; data: T } | ApiFailure> {
  let response: Response;
  try {
    response = await fetch(`${API_BASE_URL}${path}`, init);
  } catch {
    return { ok: false, status: 0 };
  }

  if (!response.ok) return readFailure(response);

  try {
    const data = (await response.json()) as T;
    return { ok: true, data };
  } catch {
    return { ok: false, status: 0 };
  }
}

function putJson(body: unknown): RequestInit {
  return {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  };
}

export type ApplicationPreferencesResult =
  | { ok: true; data: ApplicationPreferencesResponse }
  | ApiFailure;

/** GET /application-preferences. Never 404s: an unsaved user gets the defaults. */
export function getApplicationPreferences(): Promise<ApplicationPreferencesResult> {
  return requestJson<ApplicationPreferencesResponse>("/application-preferences");
}

/**
 * PUT /application-preferences. A FULL replace: every key of
 * ApplicationPreferences must be sent (the route rejects a missing or an
 * unknown key), so the page always sends its complete state.
 */
export function saveApplicationPreferences(
  input: ApplicationPreferences,
): Promise<ApplicationPreferencesResult> {
  return requestJson<ApplicationPreferencesResponse>("/application-preferences", putJson(input));
}

export type VoluntaryDisclosuresResult = { ok: true; data: VoluntaryDisclosures } | ApiFailure;

/** GET /application-preferences/voluntary-disclosures. All-null when none are saved. */
export function getVoluntaryDisclosures(): Promise<VoluntaryDisclosuresResult> {
  return requestJson<VoluntaryDisclosures>("/application-preferences/voluntary-disclosures");
}

/** PUT /application-preferences/voluntary-disclosures. All five keys, each an option or null. */
export function saveVoluntaryDisclosures(
  input: VoluntaryDisclosures,
): Promise<VoluntaryDisclosuresResult> {
  return requestJson<VoluntaryDisclosures>(
    "/application-preferences/voluntary-disclosures",
    putJson(input),
  );
}

export type DeleteVoluntaryDisclosuresResult = { ok: true } | ApiFailure;

/**
 * DELETE /application-preferences/voluntary-disclosures: permanently
 * removes the user's disclosures row, and only that (application
 * preferences are untouched). Answers 204.
 *
 * Deliberately sends NO headers and NO body. Fastify answers 400 to a
 * request that declares `Content-Type: application/json` with an empty
 * body (git-bug 048f161 review note), so this must not reuse putJson's
 * init or add a content-type "for consistency".
 */
export async function deleteVoluntaryDisclosures(): Promise<DeleteVoluntaryDisclosuresResult> {
  let response: Response;
  try {
    response = await fetch(`${API_BASE_URL}/application-preferences/voluntary-disclosures`, {
      method: "DELETE",
    });
  } catch {
    return { ok: false, status: 0 };
  }
  if (!response.ok) return readFailure(response);
  return { ok: true };
}

export type NudgeDismissedResult =
  | { ok: true; data: ApplicationPreferencesNudgeDismissedResponse }
  | ApiFailure;

/**
 * GET /application-preferences/nudge-dismissed (ticket df4a5db): whether
 * this user already clicked "No thanks" on the dashboard's
 * ApplicationPreferencesNudge. Never 404s -- a user who never dismissed it
 * gets `{ dismissed: false }`, same discriminated-result contract as every
 * other call in this module.
 */
export function getApplicationPreferencesNudgeDismissed(): Promise<NudgeDismissedResult> {
  return requestJson<ApplicationPreferencesNudgeDismissedResponse>(
    "/application-preferences/nudge-dismissed",
  );
}

/**
 * POST /application-preferences/dismiss-nudge: permanently dismisses the
 * nudge for this user. Deliberately sends no headers and no body, same as
 * deleteVoluntaryDisclosures just above and for the same reason (Fastify
 * answers 400 to a request that declares a JSON content-type with an empty
 * body).
 */
export function dismissApplicationPreferencesNudge(): Promise<NudgeDismissedResult> {
  return requestJson<ApplicationPreferencesNudgeDismissedResponse>(
    "/application-preferences/dismiss-nudge",
    { method: "POST" },
  );
}

/**
 * Sends the resume file to POST /onboarding/resume, the pre-auth upload.
 * (This comment used to say the endpoint "does not parse or persist the
 * file yet (future ticket)" -- long since false: it stores the file and,
 * once sign-in links it, analyses it. Corrected here rather than left to
 * mislead the next reader of a function ticket 87295d9 was already
 * changing.)
 *
 * The server ACCEPTS ONLY .docx and refuses anything else with a 400 whose
 * `message` this function returns -- see UploadResumeResult.message.
 *
 * `signal` (ticket 371974b) lets the caller abort an in-flight upload --
 * SplashPage.tsx uses this to cancel a PREVIOUS pick's request the moment a
 * newer file is picked, so the previous request's own eventual response can
 * never be the one that lands last. Optional and unused by anything else
 * that calls this function.
 */
export async function uploadResume(file: File, signal?: AbortSignal): Promise<UploadResumeResult> {
  const formData = new FormData();
  formData.append("resume", file);

  const response = await fetch(`${API_BASE_URL}/onboarding/resume`, {
    method: "POST",
    body: formData,
    signal,
  });

  if (!response.ok) {
    return {
      ok: false,
      status: response.status,
      message: await readBadRequestMessage(response),
    };
  }

  return { ok: true, status: response.status };
}

export type UpdateOnboardingResumeNameResult =
  | { ok: true; data: OnboardingResumeNameResponse }
  | { ok: false; status: number; message?: string };

/**
 * Pre-auth, name-only rename for the resume uploadResume() above just
 * stored (ticket 5069124, epic 2876bb5 decision 2's second revision).
 * Hits PATCH /onboarding/resume/name, authenticated purely by the
 * `fjf_resume_token` cookie the upload set -- no file, no resume id, no
 * re-POST of anything. Same relative API_BASE_URL and default
 * same-origin `credentials` as every other call in this module, so that
 * cookie rides along automatically.
 *
 * `keepalive: true` matters here specifically: SplashPage.tsx calls this
 * on the name field's `blur`, and the most likely reason that field loses
 * focus is the visitor clicking "Sign in with Google" -- a real top-level
 * navigation away from this origin (see googleSignInUrl's doc comment).
 * Without keepalive, that navigation can abort this fetch before the
 * browser finishes sending it, which is exactly the "silently discards
 * the edit" failure 7d905d5's review found. keepalive tells the browser
 * to let the request complete in the background even after the page that
 * started it is gone, same mechanism analytics "beacon" calls rely on --
 * safe here because the body is a few bytes of JSON, nowhere near the
 * keepalive request-size ceiling browsers enforce.
 */
export async function updateOnboardingResumeName(
  name: string,
): Promise<UpdateOnboardingResumeNameResult> {
  let response: Response;
  try {
    response = await fetch(`${API_BASE_URL}/onboarding/resume/name`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name }),
      keepalive: true,
    });
  } catch {
    return { ok: false, status: 0 };
  }

  if (!response.ok) {
    return { ok: false, status: response.status, message: await readBadRequestMessage(response) };
  }

  try {
    const data = (await response.json()) as OnboardingResumeNameResponse;
    return { ok: true, data };
  } catch {
    return { ok: false, status: 0 };
  }
}

// --------------------------------------------------------------------------
// Resume management (ticket 7dff538, epic 2876bb5 child E) -- the client
// for the signed-in resume endpoints in apps/api/src/resumes/routes.ts:
// GET /resumes, PATCH /resumes/:id and PUT /resumes/selected-for-scoring.
// ResumeSummaryResponse/ListResumesResponse now live in
// @friendly-job-finder/shared (this ticket moved them out of routes.ts --
// see that file and the shared package's own doc comments) specifically so
// this module could import them instead of re-declaring them, the same
// posture every other *Response type here already has.
//
// Same never-rejects, discriminated-result contract as every other call in
// this module -- see listApplications' comment for the two failure modes
// (fetch itself rejecting; a 200 whose body isn't valid JSON) both folded
// into `{ ok: false, status: 0 }`.
// --------------------------------------------------------------------------

export type ListResumesResult =
  | { ok: true; data: ListResumesResponse }
  | { ok: false; status: number };

/**
 * Fetches the signed-in user's own resumes from GET /resumes, most
 * recently uploaded first. Never 404s (see that route's own comment) --
 * a user with zero resumes just gets `{ resumes: [] }`.
 */
export async function listResumes(): Promise<ListResumesResult> {
  let response: Response;
  try {
    response = await fetch(`${API_BASE_URL}/resumes`);
  } catch {
    return { ok: false, status: 0 };
  }

  if (!response.ok) {
    return { ok: false, status: response.status };
  }

  try {
    const data = (await response.json()) as ListResumesResponse;
    return { ok: true, data };
  } catch {
    return { ok: false, status: 0 };
  }
}

export type RenameResumeResult =
  | { ok: true; data: ResumeSummaryResponse }
  | { ok: false; status: number; message?: string };

/**
 * Parses a 400's `{ error, message }` body (apps/api's shared
 * `badRequest` helper shape -- see resumes/routes.ts) for its `message`
 * only; the `error` code itself isn't needed by either caller below the
 * way `too_many_selected` is by saveSelectedResumesForScoring. Review fix
 * F3: without this, a precise server rejection (e.g. "name must be at
 * most 200 characters") was discarded in favor of a generic "Something
 * went wrong... Mind trying again?" that invites retrying the exact same
 * rejected input forever.
 */
async function readBadRequestMessage(response: Response): Promise<string | undefined> {
  if (response.status !== 400) return undefined;
  try {
    const body = (await response.json()) as { message?: unknown } | null;
    return typeof body?.message === "string" ? body.message : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Like readBadRequestMessage, but also carries 404 and 409 explanations.
 *
 * Tailoring needs this and the 400-only helper is not enough for it. The
 * suggestions route's two most likely refusals are BOTH 409 and both are
 * precisely actionable -- `no_posting` ("this application has no stored
 * job posting, so there is nothing to tailor towards") and
 * `resume_unreadable`. Dropping those left the dialog showing a generic
 * "try again?" beside a Try again button that re-POSTs and fails
 * identically, forever: the exact dead control 4c74773 is about, in an
 * error state rather than a disabled button.
 *
 * Deliberately NOT widened to every status. A 500 has no message worth
 * showing a user, and the 400-only helper stays as it is because its
 * callers were reviewed on that behaviour.
 */
async function readRefusalMessage(response: Response): Promise<string | undefined> {
  if (response.status !== 400 && response.status !== 404 && response.status !== 409) {
    return undefined;
  }
  try {
    const body = (await response.json()) as { message?: unknown } | null;
    return typeof body?.message === "string" ? body.message : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Renames one of the signed-in user's own resumes via PATCH /resumes/:id
 * (epic 2876bb5 decision 2's revision -- "give them the option to
 * rename"). `name` is required server-side with no omitted-falls-back-to-
 * a-default leniency (unlike the pre-auth upload route), matching this
 * being an explicit user action, not onboarding -- PreferencesPage is
 * expected to validate non-empty client-side too, before ever calling
 * this, same as it already does for Save elsewhere on this page.
 */
export async function renameResume(resumeId: string, name: string): Promise<RenameResumeResult> {
  let response: Response;
  try {
    response = await fetch(`${API_BASE_URL}/resumes/${encodeURIComponent(resumeId)}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name }),
    });
  } catch {
    return { ok: false, status: 0 };
  }

  if (!response.ok) {
    return { ok: false, status: response.status, message: await readBadRequestMessage(response) };
  }

  try {
    const data = (await response.json()) as ResumeSummaryResponse;
    return { ok: true, data };
  } catch {
    return { ok: false, status: 0 };
  }
}

export type SaveSelectedResumesForScoringResult =
  | { ok: true; data: ListResumesResponse }
  | {
      ok: false;
      status: number;
      /**
       * True on a 400 whose `error` is `too_many_selected` -- apps/api's
       * PUT /resumes/selected-for-scoring answers this when the desired
       * set exceeds MAX_SELECTED_RESUMES_FOR_SCORING (3, epic 2876bb5
       * decision 1), naming the limit in `message`. PreferencesPage's own
       * UI already disables a 4th checkbox, so this is defense-in-depth
       * (a stale tab, a race between two tabs) rather than the expected
       * path -- but it's surfaced rather than swallowed, per the ticket's
       * explicit "surface it if it ever fires".
       */
      tooManySelected: boolean;
      message?: string;
    };

/**
 * Sets the FULL set of the signed-in user's resumes selected for scoring
 * via PUT /resumes/selected-for-scoring (epic 2876bb5 decision 1). A PUT,
 * not a PATCH -- `resumeIds` must be the complete desired selection, same
 * "send the whole state, not a delta" contract as savePreferences above;
 * PreferencesPage must compute the full next set (current selection plus
 * or minus the one checkbox that changed) before calling this, never send
 * just the one id that was clicked.
 */
export async function saveSelectedResumesForScoring(
  resumeIds: string[],
): Promise<SaveSelectedResumesForScoringResult> {
  let response: Response;
  try {
    response = await fetch(`${API_BASE_URL}/resumes/selected-for-scoring`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ resumeIds }),
    });
  } catch {
    return { ok: false, status: 0, tooManySelected: false };
  }

  if (!response.ok) {
    if (response.status === 400) {
      try {
        const body = (await response.json()) as { error?: string; message?: string } | null;
        return {
          ok: false,
          status: 400,
          tooManySelected: body?.error === "too_many_selected",
          message: typeof body?.message === "string" ? body.message : undefined,
        };
      } catch {
        return { ok: false, status: 400, tooManySelected: false };
      }
    }
    return { ok: false, status: response.status, tooManySelected: false };
  }

  try {
    const data = (await response.json()) as ListResumesResponse;
    return { ok: true, data };
  } catch {
    return { ok: false, status: 0, tooManySelected: false };
  }
}

export type AddResumeResult =
  | { ok: true; data: ResumeSummaryResponse }
  | { ok: false; status: number; message?: string };

/**
 * Uploads an additional resume for the signed-in user, with a REQUIRED
 * name, via POST /resumes -- the "Add a resume" affordance in search
 * preferences (ticket 7dff538). Repeatable without limit on STORAGE (the
 * cap of 3 in saveSelectedResumesForScoring above is on SELECTION, a
 * separate thing -- epic 2876bb5 decision 1).
 *
 * THE ROUTE THIS CALLS NOW EXISTS. When ticket 7dff538 wrote this
 * function, apps/api had no authenticated resume-upload route at all --
 * child A (63b9edb) had shipped only GET /resumes, PATCH /resumes/:id and
 * PUT /resumes/selected-for-scoring, and the sole upload endpoint, POST
 * /onboarding/resume, is the pre-auth/anonymous-correlation-cookie route
 * with no session-authenticated path for an already-signed-in user. So
 * this function was written and tested against the contract the UI needed
 * and a real click 404'd, behind a VITE_ADD_RESUME_ENABLED flag, rather
 * than faking success. Ticket 0c56e1f built POST /resumes (apps/api/src/
 * resumes/routes.ts, plus createResumeForUser in apps/api/src/db/
 * queries.ts -- an insert that writes `user_id` directly, which
 * createAnonymousResumeUpload deliberately does not) and removed that
 * flag. The contract is unchanged from what this function already sent: a
 * `resume` file part, a REQUIRED `name` field, and a
 * ResumeSummaryResponse back. Two behaviors worth knowing here rather
 * than rediscovering: the server REJECTS an empty or whitespace-only name
 * (there is no server-side default on this route -- "Resume N" numbering
 * is this client's job), and a newly added resume comes back
 * `selectedForScoring: false` always, because the cap of 3 lives in
 * saveSelectedResumesForScoring above and nothing may assume there is
 * room.
 */
export async function addResume(file: File, name: string): Promise<AddResumeResult> {
  const formData = new FormData();
  formData.append("resume", file);
  formData.append("name", name);

  let response: Response;
  try {
    response = await fetch(`${API_BASE_URL}/resumes`, {
      method: "POST",
      body: formData,
    });
  } catch {
    return { ok: false, status: 0 };
  }

  if (!response.ok) {
    return { ok: false, status: response.status, message: await readBadRequestMessage(response) };
  }

  try {
    const data = (await response.json()) as ResumeSummaryResponse;
    return { ok: true, data };
  } catch {
    return { ok: false, status: 0 };
  }
}

// --------------------------------------------------------------------------
// Tailored resumes (ticket da7ec2e, epic 491aaa0) -- the client for the
// four routes in apps/api/src/resumes/tailored-routes.ts. That module is
// the source of truth for these shapes; the types below are a deliberate
// DUPLICATE of its exported interfaces rather than an import, because
// apps/web cannot depend on apps/api's package. Field names and literal
// unions are kept byte-for-byte identical on purpose so a value read from
// one of these calls can be sent straight back into submitTailoredResume
// without any reshaping.
//
// The round trip is STATELESS (see that file's module comment): nothing
// persists the suggestion set between the two POSTs, so this module's
// callers (TailoredResumeDialog) must hold the full suggestion list
// themselves for the life of the dialog -- that is what makes the 409
// recovery path (submitTailoredResume's `changes_refused` branch) buildable
// with no second paid model call.
// --------------------------------------------------------------------------

/** Mirrors apps/api's ParagraphAnchor. */
export interface ParagraphAnchorDto {
  part: string;
  paragraphIndex: number;
  expectedText: string;
}

/** Mirrors apps/api's TailoringPlacement. `relocated` must be shown, never silently dropped (Nicole, 2026-12-17). */
export type TailoringPlacementDto = "as_requested" | "relocated";

/** What both kinds of change carry. Mirrors apps/api's suggestion base. */
interface TailoringSuggestionBaseDto {
  suggestionId: string;
  requestedAnchor: ParagraphAnchorDto;
  actualAnchor: ParagraphAnchorDto;
  placement: TailoringPlacementDto;
  reason: string;
}

/**
 * Mirrors apps/api's TailoringSuggestion -- one approvable change, of which
 * there are now two kinds (ticket 63dc09e).
 *
 * `replace` rewrites the anchor paragraph. `insert_after` adds a NEW
 * paragraph immediately after it and leaves the anchor alone -- so the card
 * for one has no "current wording" to strike through, because nothing is
 * being replaced.
 *
 * THE TEXT LIVES IN A DIFFERENT FIELD per operation, exactly as it does on
 * the server, and for the server's reason: the field that arrives IS the
 * operation, so a change stripped of its `operation` string can never be
 * mistaken for the destructive one.
 */
export type TailoringSuggestionDto =
  | (TailoringSuggestionBaseDto & { operation: "replace"; replacementText: string })
  | (TailoringSuggestionBaseDto & { operation: "insert_after"; insertedText: string });

/** Mirrors apps/api's TailoringRefusalReason. */
export type TailoringRefusalReasonDto =
  | "unknown_part"
  | "unresolvable_anchor"
  | "ambiguous_anchor"
  | "duplicate_anchor"
  | "empty_replacement"
  | "empty_insertion"
  | "no_change"
  | "too_long"
  | "over_limit"
  | "no_insertion_site";

/**
 * Mirrors apps/api's TailoringRefusal -- a change the model proposed that
 * could not be offered for approval at all. NEVER the same thing as a
 * `relocated` suggestion (which IS offered, just flagged): this array is
 * what tells a caller "the model suggested six things we couldn't anchor"
 * apart from "the model suggested nothing" -- see
 * TailoringSuggestionsResponseDto.refusals below.
 */
export interface TailoringRefusalDto {
  reason: TailoringRefusalReasonDto;
  requestedAnchor: ParagraphAnchorDto;
}

/** Mirrors apps/api's TailoringSuggestionsResponse. */
export interface TailoringSuggestionsResponseDto {
  applicationId: string;
  resumeId: string;
  status: "suggested" | "skipped";
  skippedReason: "disabled" | "empty_resume" | "empty_job_description" | null;
  /**
   * The story this set tells, as a short label to show ABOVE the cards
   * (ticket 7bc03a9). A label and nothing more: every suggestion below it
   * still stands on its own and any subset may be approved. Null when the
   * server sent none (a skipped call always sends none) -- then nothing is
   * shown, because it is a caption, not a gate.
   */
  positioning: string | null;
  suggestions: TailoringSuggestionDto[];
  refusals: TailoringRefusalDto[];
}

/**
 * One change as the client sends it back for approval -- mirrors apps/api's
 * ApprovedSuggestionInput.
 *
 * NO `operation` FIELD, deliberately. The server derives it from WHICH TEXT
 * FIELD arrives and refuses a change carrying both, so an `operation` here
 * would be a second, unread copy of the same fact -- and the dangerous kind
 * of copy, since the two could disagree. Sending `replacementText` for
 * something the model proposed as an insertion would overwrite the paragraph
 * the user wanted a bullet added after; the union is what makes that a
 * compile error.
 */
export type ApprovedChangeDto =
  | (TailoringSuggestionBaseDto & { replacementText: string })
  | (TailoringSuggestionBaseDto & { insertedText: string });

/** Mirrors apps/api's TailoredResumeResponse. */
export interface TailoredResumeResponseDto {
  id: string;
  applicationId: string;
  resumeId: string;
  fileName: string;
  contentType: string;
  fileSize: number;
  createdAt: string;
  matchScore: number | null;
  approvedChanges: ApprovedChangeDto[];
}

/** One refused change from a 409 `changes_refused` response. */
export interface RefusedChangeDto {
  suggestionId: string;
  reason: string;
  part: string;
  paragraphIndex: number;
}

export type RequestTailoringSuggestionsResult =
  | { ok: true; data: TailoringSuggestionsResponseDto }
  | { ok: false; status: number; message?: string };

/**
 * Asks for suggestions via POST /applications/:id/tailored-resume/suggestions.
 * Spends real money server-side (one Opus call), so this is only ever called
 * once per dialog open, on the user's explicit "Tailor this resume" click --
 * never polled, never retried automatically.
 *
 * `options.timeoutMs` is passed through to `fetch`'s own AbortSignal
 * (ticket aea524a's `timeoutSignal`, same mechanism as listApplications):
 * without it this call has NO timeout at all, and a hung response would
 * leave the dialog's "Tailoring..." loading state with no way out -- exactly
 * the frozen-gate failure mode ticket 4c74773 named as the house rule. The
 * caller passes a generous bound (the dialog uses 90s, matched to the
 * engine's own "effort high" Opus call) so a real failure surfaces as an
 * error state with a retry, not an infinite spinner.
 */
export async function requestTailoringSuggestions(
  applicationId: string,
  resumeId: string,
  options?: { timeoutMs?: number },
): Promise<RequestTailoringSuggestionsResult> {
  let response: Response;
  try {
    response = await fetch(
      `${API_BASE_URL}/applications/${encodeURIComponent(applicationId)}/tailored-resume/suggestions`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ resumeId }),
        signal: timeoutSignal(options?.timeoutMs),
      },
    );
  } catch {
    return { ok: false, status: 0 };
  }

  if (!response.ok) {
    return { ok: false, status: response.status, message: await readRefusalMessage(response) };
  }

  try {
    const data = (await response.json()) as TailoringSuggestionsResponseDto;
    return { ok: true, data };
  } catch {
    return { ok: false, status: 0 };
  }
}

export type SubmitTailoredResumeResult =
  | { ok: true; data: TailoredResumeResponseDto }
  /**
   * The 409 `changes_refused` case (decision 2 in tailored-routes.ts's
   * header): nothing was stored, and every refused suggestionId comes back
   * so the caller can drop exactly those and resubmit the rest -- the
   * recovery path this ticket exists to build, with no second paid call.
   */
  | { ok: false; kind: "changes_refused"; refused: RefusedChangeDto[]; message: string }
  /**
   * The 400 `no_changes_approved` case. TailoredResumeDialog is expected to
   * never actually trigger this -- it disables Generate at zero approvals
   * client-side -- so this branch is defense-in-depth, not the expected
   * path. Still typed explicitly so a caller can show the server's own
   * reason rather than a generic failure if it's ever reached anyway.
   */
  | { ok: false; kind: "no_changes_approved"; message: string }
  | { ok: false; kind: "other"; status: number; message?: string };

/**
 * Approves a subset and generates the file via POST
 * /applications/:id/tailored-resume. One gate, no second whole-file
 * confirmation (Nicole, 2026-12-17) -- this is also the call
 * TailoredResumeDialog re-sends, with `approved` narrowed, when a prior
 * attempt came back `changes_refused`.
 */
export async function submitTailoredResume(
  applicationId: string,
  resumeId: string,
  approved: ApprovedChangeDto[],
): Promise<SubmitTailoredResumeResult> {
  let response: Response;
  try {
    response = await fetch(
      `${API_BASE_URL}/applications/${encodeURIComponent(applicationId)}/tailored-resume`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ resumeId, approved }),
      },
    );
  } catch {
    return { ok: false, kind: "other", status: 0 };
  }

  if (response.ok) {
    try {
      const data = (await response.json()) as TailoredResumeResponseDto;
      return { ok: true, data };
    } catch {
      return { ok: false, kind: "other", status: 0 };
    }
  }

  if (response.status === 400) {
    try {
      const body = (await response.json()) as { error?: string; message?: string } | null;
      if (body?.error === "no_changes_approved") {
        return {
          ok: false,
          kind: "no_changes_approved",
          message: body?.message ?? "Approve at least one change to generate a tailored resume.",
        };
      }
      return { ok: false, kind: "other", status: 400, message: body?.message };
    } catch {
      return { ok: false, kind: "other", status: 400 };
    }
  }

  if (response.status === 409) {
    try {
      const body = (await response.json()) as {
        error?: string;
        message?: string;
        refused?: RefusedChangeDto[];
      } | null;
      if (body?.error === "changes_refused" && Array.isArray(body.refused)) {
        return {
          ok: false,
          kind: "changes_refused",
          refused: body.refused,
          message:
            body?.message ??
            "Some approved changes no longer match this resume, so no file was generated.",
        };
      }
      return { ok: false, kind: "other", status: 409, message: body?.message };
    } catch {
      return { ok: false, kind: "other", status: 409 };
    }
  }

  return { ok: false, kind: "other", status: response.status };
}

/** Mirrors apps/api's TailoredScoreProjectionResponse (ticket 218d9d9). */
export interface TailoredScoreProjectionDto {
  applicationId: string;
  resumeId: string;
  /**
   * The real score of the UNCHANGED resume, measured in the SAME request
   * that produced `projectedScore` (ticket ff3402d). Null means that one
   * call failed -- NOT "never scored", which is no longer a case: this
   * used to be a stored `application_resume_scores` row read from an
   * earlier, possibly differently-prompted scoring, and pairing it with a
   * fresh number charged the scorer's own variance to the user's edits.
   */
  baselineScore: number | null;
  /** That measurement's four sub-scores; null exactly when `baselineScore` is (ticket 5d0c45f). */
  baselineComponents: MatchScoreComponents | null;
  /**
   * The real score of the resume with EVERY suggestion applied, or null
   * when the server could not produce one.
   *
   * THIS NUMBER MUST ALWAYS BE SHOWN WITH ITS "if you accept all changes"
   * LABEL. It is a score of a document that only exists if the user
   * accepts everything; the moment one card is rejected it describes a
   * file they will not get, and showing it unlabelled as "your score" is
   * the silent-wrongness class Nicole has ruled out twice.
   */
  projectedScore: number | null;
  /**
   * That projected score's four sub-scores, null exactly when
   * `projectedScore` is (ticket 5d0c45f). Compared against
   * `baselineComponents` to show WHICH dimensions tailoring moved -- the
   * thing a flat 80% -> 80% headline cannot say. Compared through
   * measurablyMovedMatchScoreComponents (packages/shared), which requires
   * a dimension to clear its own measured noise span before it is called
   * movement at all (ticket ff3402d).
   *
   * Carries the same "if you accept all changes" labelling obligation the
   * number above does: these describe the same hypothetical document.
   */
  projectedComponents: MatchScoreComponents | null;
  unavailableReason: "scoring_disabled" | "scoring_failed" | null;
  /**
   * Text boxes applying EVERY suggestion would push past their declared
   * height (ticket a59f5e9), with the `suggestionId`s responsible. ALWAYS
   * present -- computed from the same hypothetical document the score
   * above is, independent of `unavailableReason`. Empty is the normal
   * case: see apps/api's own doc comment -- none of the three real
   * resumes this project holds contains a text box at all.
   */
  textBoxWarnings: TailoredResumeTextBoxWarningDto[];
}

/** Mirrors apps/api's TailoredResumeTextBoxWarning (ticket a59f5e9). */
export interface TailoredResumeTextBoxWarningDto {
  /**
   * `suggestionId`s of the approved changes that landed inside this box --
   * what lets a caller point the warning at the specific review card(s),
   * not just "something overflows".
   */
  suggestionIds: string[];
  /**
   * True means the estimate is too close to its own margin of error to
   * trust the verdict at all: render as "may not fit", never "will not
   * fit". False is a floor, not a bound -- it must not be read as "this
   * is right" either. See docx-geometry.ts's TextBoxFitChange for the
   * full error analysis this is carried from unchanged.
   */
  borderline: boolean;
  /** An estimate, not a measurement -- how far over the box's height. */
  overflowPt: number;
}

export type TailoredScoreProjectionResult =
  | { ok: true; data: TailoredScoreProjectionDto }
  /** No number this time. Deliberately carries nothing a caller could show
   * as an error: the projection is an enhancement, and a failed one is a
   * number that is absent, not a failure the user has to act on. */
  | { ok: false };

/**
 * Asks what the suggestions would score, via POST
 * /applications/:id/tailored-resume/score-projection (ticket 218d9d9).
 *
 * A SEPARATE CALL FROM requestTailoringSuggestions, by the server's own
 * design (see that route's comment): folding the scoring round trip into
 * the suggestions request would put both model calls under
 * SUGGESTIONS_TIMEOUT_MS and risk losing a perfectly good suggestion set
 * to a slow score. Called ONCE per suggestion set, with the WHOLE set --
 * never re-called as the user approves or rejects cards, because each call
 * is a paid scoring call (one per checkbox click is exactly what the
 * ticket refuses).
 *
 * `options.timeoutMs` bounds it for the same reason requestTailoringSuggestions
 * takes one: without it a hung response would leave the caller's "scoring"
 * state with no way out. Here the way out is simply no number -- every
 * failure returns `{ ok: false }` and the caller renders the suggestions
 * exactly as it would have anyway.
 */
export async function requestTailoredScoreProjection(
  applicationId: string,
  resumeId: string,
  approved: ApprovedChangeDto[],
  options?: { timeoutMs?: number },
): Promise<TailoredScoreProjectionResult> {
  let response: Response;
  try {
    response = await fetch(
      `${API_BASE_URL}/applications/${encodeURIComponent(applicationId)}/tailored-resume/score-projection`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ resumeId, approved }),
        signal: timeoutSignal(options?.timeoutMs),
      },
    );
  } catch {
    return { ok: false };
  }
  if (!response.ok) return { ok: false };
  try {
    const data = (await response.json()) as TailoredScoreProjectionDto;
    return { ok: true, data };
  } catch {
    return { ok: false };
  }
}

/**
 * The URL to download the generated .docx from GET
 * /applications/:id/tailored-resume/file. A plain href, not a fetch()
 * helper -- same reasoning as googleSignInUrl above: this is a same-origin
 * GET that the browser should handle as a normal download (cookies ride
 * along for free), not a response this module needs to parse as JSON.
 */
export function tailoredResumeFileUrl(applicationId: string): string {
  return `${API_BASE_URL}/applications/${encodeURIComponent(applicationId)}/tailored-resume/file`;
}

export type GetTailoredResumeResult =
  | { ok: true; data: TailoredResumeResponseDto }
  /**
   * Covers both "no tailored resume exists for this application" (a 404,
   * the ordinary/expected case for most rows -- nothing is broken) and
   * every other failure (network, malformed body, a non-404 error
   * status). Callers must not distinguish them: ticket 900a49f's job-card
   * surface treats "don't know" and "genuinely none" the same way --
   * show nothing -- so there is nothing for a caller to gain from a
   * finer-grained status here, and collapsing them keeps this from
   * growing an error state nobody renders.
   */
  | { ok: false };

/**
 * Ticket 900a49f: does THIS application have a tailored resume on file,
 * via GET /applications/:id/tailored-resume -- the record endpoint
 * (reviewed, e974eb6), not the /file one. Called once per application row
 * so the dashboard can surface "Tailored" + a working download WITHOUT the
 * user having to catch it at generation time, which is the whole point of
 * this ticket: today the only way to reach this data is the dialog that
 * just created it, and closing that dialog makes it unreachable despite
 * being stored.
 *
 * Deliberately does NOT invent a score: `data.matchScore` is passed through
 * exactly as the server sends it, including `null` -- `tailored_resumes
 * .match_score` is never written today (known gap, e974eb6's review), and a
 * caller must render that as "no score", never as 0.
 */
export async function getTailoredResume(applicationId: string): Promise<GetTailoredResumeResult> {
  try {
    const response = await fetch(
      `${API_BASE_URL}/applications/${encodeURIComponent(applicationId)}/tailored-resume`,
    );
    if (!response.ok) return { ok: false };
    const data = (await response.json()) as TailoredResumeResponseDto;
    // A minimal shape check, same posture as every other parsed-network-
    // response guard in this file (see requestTailoredScoreProjection's own
    // comment): a row from a mock, a future server, or a malformed response
    // must not be rendered as "a real tailored resume exists" just because
    // the status code was 200.
    if (typeof data.id !== "string" || typeof data.fileName !== "string") {
      return { ok: false };
    }
    return { ok: true, data };
  } catch {
    return { ok: false };
  }
}

// --------------------------------------------------------------------------
// Email import (ticket 0022243, epic c7015f7; status updates 904e7bc) -- the
// client for apps/api/src/email/import/routes.ts. See that file's own module
// comment for the full shape; the short version:
//
//   - POST /email-import/scan runs ONE bounded step of a brand-new scan.
//   - POST /email-import/scan/resume runs one more step of the most recent
//     scan (or a named one). A scan is many requests, not one -- the UI
//     calls this in a loop until the response's `complete` is true.
//   - POST /email-import/candidates/:id/approve creates exactly one
//     application from one candidate row, immediately.
//   - POST /email-import/candidates/:id/status moves ONE EXISTING
//     application, for the ambiguous status emails only -- the unambiguous
//     ones the scan already applied itself (ticket 904e7bc).
//
// `/email-import/scan/look-further-back` has no client here: 0022243's
// scope is the two settled buttons only, and that endpoint has no UI yet
// (ticket's own explicit OUT-of-scope list).
//
// Every function below shares one failure shape, `EmailImportFailureCode`,
// because EmailImportSection.tsx has to tell ONE specific code --
// `google_reauth_required` -- apart from every other failure: that one
// means "reconnect your mailbox" (GoogleReauthRequiredError at the route),
// and nothing else does. Conflating it with a generic failure would send a
// user through Google's consent screen for a transient Gmail 502, which is
// exactly the mistake apps/api's own `failure()` handler was written to
// prevent on the server side -- the client has to preserve that
// distinction, not flatten it back into "something went wrong".
// --------------------------------------------------------------------------

/**
 * Every `error` code apps/api's email-import routes can send, across all
 * four endpoints this module calls, plus `network_error` for the three
 * client-side failure modes (fetch threw, non-JSON body, JSON that didn't
 * parse) that never carry a server-issued code at all. A string outside
 * this union is still accepted at the type level (see the result types
 * below) -- an unrecognized code is rendered as a generic failure, not a
 * crash, so a server-side code this file hasn't been taught about yet
 * degrades safely instead of throwing.
 */
export type EmailImportFailureCode =
  | "google_not_configured"
  | "google_reauth_required"
  | "gmail_unavailable"
  | "classifier_failed"
  | "scan_already_running"
  | "no_scan"
  | "email_import_failed"
  | "invalid_lookback_days"
  | "invalid_scan_id"
  | "candidate_not_found"
  | "not_approvable"
  // Ticket c62e5f7, POST /email-import/candidates/:id/dismiss.
  | "not_dismissable"
  // Ticket 904e7bc, POST /email-import/candidates/:id/status.
  | "invalid_application_id"
  | "status_change_refused"
  | "not_a_status_candidate"
  | "not_a_status_update"
  | "network_error";

/** Reads `{error, message}` off a non-2xx email-import response. Unlike
 * `readFailure` above (which only bothers for a 400), every status this
 * feature can return carries a meaningful `error` code -- 409
 * `scan_already_running`/`google_reauth_required` chief among them -- so
 * this always tries to read one. */
async function readEmailImportFailure(
  response: Response,
): Promise<{ status: number; code: string }> {
  try {
    const body = (await response.json()) as { error?: unknown } | null;
    return {
      status: response.status,
      code: typeof body?.error === "string" ? body.error : "email_import_failed",
    };
  } catch {
    return { status: response.status, code: "email_import_failed" };
  }
}

export type EmailImportScanResult =
  | { ok: true; data: EmailImportScanResponse }
  | { ok: false; status: number; code: EmailImportFailureCode | string };

/** Shared by startEmailImportScan and resumeEmailImportScan -- both POST a
 * JSON body and get back the same EmailImportScanResponse shape, whether
 * this is the first step of a brand-new scan or one more step of an
 * existing one. */
async function postEmailImportScanStep(
  path: string,
  body: Record<string, unknown>,
): Promise<EmailImportScanResult> {
  let response: Response;
  try {
    response = await fetch(`${API_BASE_URL}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  } catch {
    return { ok: false, status: 0, code: "network_error" };
  }

  if (!response.ok) {
    const failure = await readEmailImportFailure(response);
    return { ok: false, ...failure };
  }

  try {
    const data = (await response.json()) as EmailImportScanResponse;
    return { ok: true, data };
  } catch {
    return { ok: false, status: 0, code: "network_error" };
  }
}

/**
 * POST /email-import/scan -- always starts a brand-new scan (see that
 * route's own doc comment on why: the button this serves means "look now",
 * not "pick up where I left off"). `lookbackDays` is omitted here on
 * purpose everywhere this is called today: 0022243 ships no UI for
 * choosing it, so every call takes the server's default (90 days).
 */
export function startEmailImportScan(lookbackDays?: number): Promise<EmailImportScanResult> {
  return postEmailImportScanStep(
    "/email-import/scan",
    lookbackDays === undefined ? {} : { lookbackDays },
  );
}

/**
 * POST /email-import/scan/resume -- one more step of `scanId`, or (when
 * omitted) this user's most recent scan. The closed-laptop endpoint: the
 * UI never has to remember a scan id across a reload because the server
 * already knows which one is "the" scan for this account.
 */
export function resumeEmailImportScan(scanId?: string): Promise<EmailImportScanResult> {
  return postEmailImportScanStep(
    "/email-import/scan/resume",
    scanId === undefined ? {} : { scanId },
  );
}

export type EmailImportApproveResult =
  | {
      ok: true;
      created: true;
      application: EmailImportApprovedApplicationResponse;
      status: ApplicationStatus;
    }
  | {
      ok: true;
      created: false;
      reason: "already_tracked" | "already_approved";
      applicationId: string;
    }
  | { ok: false; status: number; code: EmailImportFailureCode | string };

/**
 * POST /email-import/candidates/:id/approve -- creates exactly one
 * application immediately. `already_tracked`/`already_approved` are
 * reported as `ok: true` with `created: false`, matching the route's own
 * comment: from the user's side, "it's already there" is the thing she
 * wanted to be true, not an error.
 *
 * Note the route's own `status` field sits ALONGSIDE `application` in the
 * `created` body, not inside it (see EmailImportApproveCreatedResponse in
 * packages/shared) -- easy to get wrong by nesting it, since every other
 * field this call cares about does live on `application`.
 */
export async function approveEmailImportCandidate(
  candidateId: string,
): Promise<EmailImportApproveResult> {
  let response: Response;
  try {
    response = await fetch(
      `${API_BASE_URL}/email-import/candidates/${encodeURIComponent(candidateId)}/approve`,
      { method: "POST" },
    );
  } catch {
    return { ok: false, status: 0, code: "network_error" };
  }

  if (!response.ok) {
    const failure = await readEmailImportFailure(response);
    return { ok: false, ...failure };
  }

  try {
    const data = (await response.json()) as
      | EmailImportApproveCreatedResponse
      | { created: false; reason: "already_tracked" | "already_approved"; applicationId: string };
    if (data.created) {
      return { ok: true, created: true, application: data.application, status: data.status };
    }
    return { ok: true, created: false, reason: data.reason, applicationId: data.applicationId };
  } catch {
    return { ok: false, status: 0, code: "network_error" };
  }
}

export type EmailStatusPickResult =
  | {
      ok: true;
      updated: true;
      applicationId: string;
      company: string;
      role: string | null;
      status: ApplicationStatus;
    }
  | { ok: true; updated: false; reason: "already_applied"; applicationId: string | null }
  | { ok: false; status: number; code: EmailImportFailureCode | string };

/**
 * POST /email-import/candidates/:id/status (ticket 904e7bc) -- applies ONE
 * ambiguous status email to the application the user picked.
 *
 * Only ambiguous ones reach here. A status email that matched exactly one
 * application was already applied by the scan itself (Nicole's rule: apply
 * automatically when exactly one matches, ask when more than one), so there
 * is nothing for this client to do about those.
 *
 * `already_applied` is `ok: true` with `updated: false`, matching the route
 * and matching approveEmailImportCandidate's treatment of `already_approved`:
 * "it's already done" is the thing she wanted to be true, not a failure.
 */
export async function pickEmailStatusUpdate(
  candidateId: string,
  applicationId: string,
): Promise<EmailStatusPickResult> {
  let response: Response;
  try {
    response = await fetch(
      `${API_BASE_URL}/email-import/candidates/${encodeURIComponent(candidateId)}/status`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ applicationId }),
      },
    );
  } catch {
    return { ok: false, status: 0, code: "network_error" };
  }

  if (!response.ok) {
    const failure = await readEmailImportFailure(response);
    return { ok: false, ...failure };
  }

  try {
    const data = (await response.json()) as
      | EmailStatusUpdateAppliedResponse
      | EmailStatusUpdateAlreadyAppliedResponse;
    if (data.updated) {
      return {
        ok: true,
        updated: true,
        applicationId: data.applicationId,
        company: data.company,
        role: data.role,
        status: data.status,
      };
    }
    return { ok: true, updated: false, reason: data.reason, applicationId: data.applicationId };
  } catch {
    return { ok: false, status: 0, code: "network_error" };
  }
}

export type EmailImportDismissResult =
  | { ok: true; dismissed: boolean }
  | { ok: false; status: number; code: EmailImportFailureCode | string };

/**
 * POST and DELETE /email-import/candidates/:id/dismiss (ticket c62e5f7) --
 * sets one row aside without deciding it, and puts it back.
 *
 * ONE FUNCTION FOR BOTH DIRECTIONS because they differ only in the method and
 * in the state they leave behind: the path, the failure shape and the
 * response body are identical, and the Reject button that calls them is a
 * single toggle. Two near-identical functions would be two places to keep the
 * URL in step.
 *
 * WHY THE SKIP NEEDS THE NETWORK AT ALL. Until this ticket a skip was purely
 * local state, so it survived exactly as long as the component did: pressing
 * Done forgot every one of them and the next scan re-offered all of them as
 * fresh unmarked candidates. Nicole's words were "they can be left until the
 * user wants to decide"; nothing short of a server write makes that true.
 *
 * Both directions are idempotent server-side, so a double click is harmless
 * and reports the state it asked for rather than a conflict.
 */
export async function setEmailImportCandidateDismissed(
  candidateId: string,
  dismissed: boolean,
): Promise<EmailImportDismissResult> {
  let response: Response;
  try {
    response = await fetch(
      `${API_BASE_URL}/email-import/candidates/${encodeURIComponent(candidateId)}/dismiss`,
      { method: dismissed ? "POST" : "DELETE" },
    );
  } catch {
    return { ok: false, status: 0, code: "network_error" };
  }

  if (!response.ok) {
    const failure = await readEmailImportFailure(response);
    return { ok: false, ...failure };
  }

  try {
    const data = (await response.json()) as Partial<EmailImportDismissResponse> | null;
    // A 200 with no recognizable shape is a failure, not a silent success --
    // the same posture getEmailImportPendingCount takes below, and for the
    // same reason: a test's catch-all body would otherwise read as a
    // confirmed write that never happened.
    if (typeof data?.dismissed !== "boolean") {
      return { ok: false, status: 0, code: "network_error" };
    }
    return { ok: true, dismissed: data.dismissed };
  } catch {
    return { ok: false, status: 0, code: "network_error" };
  }
}

export type EmailImportPendingCountResult =
  | { ok: true; pendingCount: number }
  | { ok: false; status: number; code: EmailImportFailureCode | string };

/**
 * GET /email-import/pending-count (ticket 8cbe57b) -- how many of this
 * user's examined emails are still awaiting a decision, across every scan
 * she has ever run.
 *
 * THE ONE CALL THAT NEEDS NO SCAN IN MEMORY AT ALL. This is what makes the
 * pending count survive pressing Done and a full page reload ("if they do
 * hit done or leave before sorting, we could have the total pending in the
 * parens on the button") -- EmailImportScanResponse's own counts are scoped
 * to one scan's own messages and cannot answer that; see
 * apps/api/src/email/import/scan.ts's countPendingEmailImportDecisions for
 * the server-side definition this mirrors.
 */
export async function getEmailImportPendingCount(): Promise<EmailImportPendingCountResult> {
  let response: Response;
  try {
    response = await fetch(`${API_BASE_URL}/email-import/pending-count`);
  } catch {
    return { ok: false, status: 0, code: "network_error" };
  }

  if (!response.ok) {
    const failure = await readEmailImportFailure(response);
    return { ok: false, ...failure };
  }

  try {
    const data = (await response.json()) as Partial<EmailImportPendingCountResponse> | null;
    // A 200 with no recognizable shape is treated as a failure here, not as
    // "zero pending" -- the same posture the tailored-resume indicator takes
    // on an unrecognized 200 (DashboardPage.test.tsx's own comment on that).
    // A test's catch-all applications-list body is exactly this case.
    if (typeof data?.pendingCount !== "number") {
      return { ok: false, status: 0, code: "network_error" };
    }
    return { ok: true, pendingCount: data.pendingCount };
  } catch {
    return { ok: false, status: 0, code: "network_error" };
  }
}

// --------------------------------------------------------------------------
// ApplyBot pause-and-resume (ticket b1f1a40, child #6 of epic 7dfa30b) --
// the client for apps/api/src/applybot/routes.ts. Same never-rejects,
// discriminated-result contract as every other call in this module.
// --------------------------------------------------------------------------

export type ListApplyBotJobsNeedingInputResult =
  | { ok: true; data: ListApplyBotPausedJobsResponse }
  | { ok: false; status: number };

/**
 * Every ApplyBot job of the signed-in user's currently waiting on them --
 * GET /applybot/jobs/needs-input. An empty `jobs` array is the common case
 * (nothing waiting), not an error.
 */
export async function listApplyBotJobsNeedingInput(): Promise<ListApplyBotJobsNeedingInputResult> {
  let response: Response;
  try {
    response = await fetch(`${API_BASE_URL}/applybot/jobs/needs-input`);
  } catch {
    return { ok: false, status: 0 };
  }

  if (!response.ok) {
    return { ok: false, status: response.status };
  }

  try {
    const data = (await response.json()) as Partial<ListApplyBotPausedJobsResponse> | null;
    // A 200 with no recognizable `jobs` array is treated as a failure, not
    // as "nothing paused" -- same posture as getEmailImportPendingCount
    // above. This component renders nothing on failure either way (see
    // ApplyBotNeedsInputSection), so the distinction is about not reading
    // a malformed body as real data, not about what the dashboard shows.
    if (!Array.isArray(data?.jobs)) {
      return { ok: false, status: 0 };
    }
    return { ok: true, data: { jobs: data.jobs } };
  } catch {
    return { ok: false, status: 0 };
  }
}

export type AnswerApplyBotJobQuestionsResult =
  | { ok: true; data: ApplyBotAnswerQuestionsResponse }
  | { ok: false; status: number };

/**
 * Records the user's answers to one paused job's questions via POST
 * /applybot/jobs/:jobId/answers -- design §4.3's faithful tuple, stored as
 * the user gave it. Does NOT resume the job; see resumeApplyBotJob below,
 * a deliberately separate call so a user can save an answer without
 * committing to re-running ApplyBot yet.
 */
export async function answerApplyBotJobQuestions(
  jobId: string,
  answers: ApplyBotAnswerInput[],
): Promise<AnswerApplyBotJobQuestionsResult> {
  let response: Response;
  try {
    response = await fetch(`${API_BASE_URL}/applybot/jobs/${encodeURIComponent(jobId)}/answers`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ answers }),
    });
  } catch {
    return { ok: false, status: 0 };
  }

  if (!response.ok) {
    return { ok: false, status: response.status };
  }

  try {
    const data = (await response.json()) as ApplyBotAnswerQuestionsResponse;
    return { ok: true, data };
  } catch {
    return { ok: false, status: 0 };
  }
}

export type ResumeApplyBotJobResult =
  | { ok: true; data: ApplyBotResumeResponse }
  | { ok: false; status: number };

/**
 * Puts a paused job back on the queue via POST /applybot/jobs/:jobId/resume.
 * Works whether or not the user has answered anything first -- see
 * apps/api/src/applybot/jobs.ts's resumeApplyJob; this call does not
 * enforce a "must answer first" rule the server itself does not have.
 */
export async function resumeApplyBotJob(jobId: string): Promise<ResumeApplyBotJobResult> {
  let response: Response;
  try {
    response = await fetch(`${API_BASE_URL}/applybot/jobs/${encodeURIComponent(jobId)}/resume`, {
      method: "POST",
    });
  } catch {
    return { ok: false, status: 0 };
  }

  if (!response.ok) {
    return { ok: false, status: response.status };
  }

  try {
    const data = (await response.json()) as ApplyBotResumeResponse;
    return { ok: true, data };
  } catch {
    return { ok: false, status: 0 };
  }
}

export type AbandonApplyBotJobResult =
  | { ok: true; data: ApplyBotAbandonResponse }
  | { ok: false; status: number };

/**
 * Ends a structural pause via POST /applybot/jobs/:jobId/abandon (ticket
 * 5774682) -- the dashboard's other way out of "Needs your input", for the
 * pause Resume can never actually resolve: a multi-page form or an
 * unresolvable submit control reaches the same pause every time it is
 * re-planned, so Resume alone leaves the user re-pressing a button that
 * cannot help. See apps/api/src/applybot/jobs.ts's abandonApplyJob for the
 * server-side predicate (refused once a worker owns the job, or once it has
 * crossed the submit boundary).
 */
export async function abandonApplyBotJob(jobId: string): Promise<AbandonApplyBotJobResult> {
  let response: Response;
  try {
    response = await fetch(`${API_BASE_URL}/applybot/jobs/${encodeURIComponent(jobId)}/abandon`, {
      method: "POST",
    });
  } catch {
    return { ok: false, status: 0 };
  }

  if (!response.ok) {
    return { ok: false, status: response.status };
  }

  try {
    const data = (await response.json()) as ApplyBotAbandonResponse;
    return { ok: true, data };
  } catch {
    return { ok: false, status: 0 };
  }
}

export type EnqueueApplyBotJobResult =
  | { ok: true; data: EnqueueApplyBotJobResponse }
  | { ok: false; status: number; error: string | null };

/**
 * The button: "Apply with ApplyBot" / "Add to ApplyBot queue" (ticket
 * b3235ef, child #7). POSTs /applications/:id/applybot-jobs -- see that
 * route's own doc comment in apps/api/src/applications/routes.ts for the
 * three non-error outcomes ("enqueued", "already-queued", or a 409) and
 * the 404 posture (indistinguishable from an application that doesn't
 * exist, same as every other per-user lookup this module calls).
 *
 * `error` on the failure branch is the response body's own `error` field
 * when one parses -- `null` for a network failure or a body that isn't
 * JSON, same "don't guess" posture as every other call in this module's
 * `status: 0` branch. A 409's `error` is ONE of TWO distinct codes, not
 * one shared sentence -- review of this ticket found `needs_human` used
 * to mean two different real situations with no way for this layer to
 * tell them apart, so the caller fell back to a hardcoded message for
 * both and the server's own honest copy for the second case never
 * reached the screen. Now:
 *
 *   "needs_human"                a previous job for this application is
 *                                PAUSED, pre-submit -- answerable in
 *                                "Needs your input" (child #6).
 *   "needs_human_unknown_submit" a previous job stopped AT OR PAST the
 *                                submit boundary; ApplyBot does not know
 *                                whether it was submitted, and this is
 *                                NOT answerable in "Needs your input" --
 *                                that section filters to pre-submit jobs
 *                                only and will never show this one.
 *
 * DashboardPage's click handler branches on the code, not on `message`:
 * see its own doc comment for why trusting a server-supplied sentence
 * to carry this distinction was exactly the bug.
 */
export async function enqueueApplyBotJob(applicationId: string): Promise<EnqueueApplyBotJobResult> {
  let response: Response;
  try {
    response = await fetch(
      `${API_BASE_URL}/applications/${encodeURIComponent(applicationId)}/applybot-jobs`,
      { method: "POST" },
    );
  } catch {
    return { ok: false, status: 0, error: null };
  }

  if (!response.ok) {
    let error: string | null = null;
    try {
      const body = (await response.json()) as { error?: unknown };
      if (typeof body.error === "string") error = body.error;
    } catch {
      // Body wasn't JSON (or wasn't readable) -- `error` stays null.
    }
    return { ok: false, status: response.status, error };
  }

  try {
    const data = (await response.json()) as EnqueueApplyBotJobResponse;
    return { ok: true, data };
  } catch {
    return { ok: false, status: 0, error: null };
  }
}

export type GetApplyBotHeldSessionResult =
  | { ok: true; data: ApplyBotHeldSessionResponse }
  | { ok: false; status: number };

/**
 * Is ApplyBot holding a filled page open for this user right now (ticket
 * f2c6c46, step 2 of epic 389767f)?
 *
 * A FAILED FETCH IS NOT "NOTHING IS HELD". `{ ok: false }` means this call
 * did not land; `{ ok: true, data: { held: null } }` means ApplyBot
 * genuinely is not holding anything. The caller has to tell those apart,
 * because the first is our problem and the second is the ordinary quiet
 * state -- same posture as getApplyBotQueueStatus above.
 *
 * `workerReachable: false` inside a successful response is a THIRD thing
 * again: the API answered, and its answer is that the ApplyBot worker is not
 * running. See the shared type for why those are one flag and not three.
 */
export async function getApplyBotHeldSession(): Promise<GetApplyBotHeldSessionResult> {
  let response: Response;
  try {
    response = await fetch(`${API_BASE_URL}/applybot/held-session`);
  } catch {
    return { ok: false, status: 0 };
  }
  if (!response.ok) {
    return { ok: false, status: response.status };
  }
  try {
    const data = (await response.json()) as Partial<ApplyBotHeldSessionResponse> | null;
    if (typeof data?.workerReachable !== "boolean") {
      return { ok: false, status: 0 };
    }
    const held = data.held ?? null;
    if (held === null) {
      return { ok: true, data: { held: null, workerReachable: data.workerReachable } };
    }
    if (
      typeof held.jobId !== "string" ||
      typeof held.applicationId !== "string" ||
      typeof held.expiresAt !== "string"
    ) {
      // A body shaped wrongly is a failure, never a half-rendered strip
      // claiming ApplyBot is holding something open.
      return { ok: false, status: 0 };
    }
    return {
      ok: true,
      data: {
        workerReachable: data.workerReachable,
        held: {
          jobId: held.jobId,
          applicationId: held.applicationId,
          heldAt: typeof held.heldAt === "string" ? held.heldAt : held.expiresAt,
          expiresAt: held.expiresAt,
          url: typeof held.url === "string" ? held.url : "",
          title: typeof held.title === "string" ? held.title : "",
        },
      },
    };
  } catch {
    return { ok: false, status: 0 };
  }
}

/**
 * The URL of the frame stream itself (ticket f2c6c46). Not a `fetch` --
 * `EventSource` opens it, which is why this module exports the URL rather
 * than a function that reads it: the component owns the connection's
 * lifetime, because closing it is how the screencast stops.
 */
export const APPLYBOT_HELD_SESSION_STREAM_URL = `${API_BASE_URL}/applybot/held-session/stream`;

export type SubmitApplyBotHeldSessionResult =
  | { ok: true; data: ApplyBotHeldSessionSubmitResponse }
  | { ok: false; status: number };

/**
 * SHE PRESSED SUBMIT on the page ApplyBot is holding open (ticket 35b79cd,
 * step 3 of epic 389767f). POST /applybot/held-session/submit.
 *
 * THE ONE IRREVERSIBLE CALL IN THIS FILE, and the only one whose failure
 * must never be read as "nothing happened". `{ ok: false }` here means this
 * REQUEST did not land -- the network dropped, or the API answered 503
 * because the worker did not come back inside its bound. It does NOT mean
 * the application was not sent: the press crosses the submit boundary in
 * the worker process and runs to its verdict whatever happens to this
 * connection. So the caller must say "check the application's own row",
 * never "try again", and this function deliberately has no retry of any
 * kind -- `submit_attempted_at` is write-once and a second press is refused
 * anyway, but the UI must not invite one.
 *
 * NO BODY AND NO PARAMETERS. Which control gets pressed was decided by the
 * server before the page was ever held; there is nothing for this side to
 * say about it. See apps/api/src/applybot/held-sessions.ts's
 * `submitOnUserRequest` for why it is that control and not a coordinate.
 *
 * IT CAN TAKE TENS OF SECONDS, because the answer is the employer's: the
 * server waits for design §5.4's observation before replying. The caller
 * has to render that wait rather than assume it is instant.
 */
export async function submitApplyBotHeldSession(): Promise<SubmitApplyBotHeldSessionResult> {
  let response: Response;
  try {
    response = await fetch(`${API_BASE_URL}/applybot/held-session/submit`, { method: "POST" });
  } catch {
    return { ok: false, status: 0 };
  }
  if (!response.ok) {
    return { ok: false, status: response.status };
  }
  try {
    const data = (await response.json()) as Partial<ApplyBotHeldSessionSubmitResponse> | null;
    if (
      data?.outcome !== "submitted" &&
      data?.outcome !== "unresolved" &&
      data?.outcome !== "already_pressed" &&
      data?.outcome !== "refused" &&
      data?.outcome !== "gone"
    ) {
      // An outcome this client cannot read is a failure, never a guess --
      // and in this one case the failure is on the side that says "go and
      // look at the row", because the press may well have happened.
      return { ok: false, status: 0 };
    }
    return {
      ok: true,
      data: { outcome: data.outcome, reason: typeof data.reason === "string" ? data.reason : null },
    };
  } catch {
    return { ok: false, status: 0 };
  }
}

export type GetApplyBotQueueStatusResult =
  | { ok: true; data: ApplyBotQueueStatusResponse }
  | { ok: false; status: number };

/**
 * This user's own ApplyBot queue depth via GET /applybot/jobs/queue
 * (ticket b3235ef, child #7) -- what drives the calm queue display and
 * the per-row button's busy/idle label. A failed fetch (network error,
 * non-2xx, or a malformed body) is reported as `{ ok: false }` rather
 * than guessed as "empty" -- same "don't read a failure as real data"
 * posture as listApplyBotJobsNeedingInput above; the caller decides what
 * to show while this hasn't resolved or has failed.
 */
export async function getApplyBotQueueStatus(): Promise<GetApplyBotQueueStatusResult> {
  let response: Response;
  try {
    response = await fetch(`${API_BASE_URL}/applybot/jobs/queue`);
  } catch {
    return { ok: false, status: 0 };
  }

  if (!response.ok) {
    return { ok: false, status: response.status };
  }

  try {
    const data = (await response.json()) as Partial<ApplyBotQueueStatusResponse> | null;
    if (
      typeof data?.queuedCount !== "number" ||
      typeof data?.runningCount !== "number" ||
      !Array.isArray(data.applicationIds)
    ) {
      return { ok: false, status: 0 };
    }
    return {
      ok: true,
      data: {
        queuedCount: data.queuedCount,
        runningCount: data.runningCount,
        // Same "don't guess" posture as the two numeric fields above --
        // a non-string entry (a malformed/unexpected body) is filtered
        // out rather than trusted, since this array goes straight into a
        // per-row `.includes(application.id)` check (ticket c7b29e1).
        applicationIds: data.applicationIds.filter((id): id is string => typeof id === "string"),
      },
    };
  } catch {
    return { ok: false, status: 0 };
  }
}

// --------------------------------------------------------------------------
// The manual job-description editor (ticket b42b56b) -- GET and PUT
// /applications/:id/job-description.
//
// WHY THESE ARE TWO CALLS AND NOT PART OF listApplications: a description is
// kilobytes of posting text that the dashboard renders NOWHERE (Nicole's own
// 2026-12-29 decision -- search-sourced rows have always had descriptions and
// the card has never shown them), and listApplications fetches up to 1000
// rows in one request. So the text is fetched only when the editor for one
// specific row is opened.
//
// Same never-rejects, discriminated-result contract as every other call in
// this module -- see listApplications' comment for the two failure modes
// (fetch itself rejecting; a 200 whose body isn't valid JSON) both folded
// into `{ ok: false, status: 0 }`.
// --------------------------------------------------------------------------

export type JobDescriptionResult =
  | { ok: true; data: ApplicationJobDescriptionResponse }
  | { ok: false; status: number; message?: string };

function jobDescriptionUrl(applicationId: string): string {
  return `${API_BASE_URL}/applications/${encodeURIComponent(applicationId)}/job-description`;
}

/**
 * Reads the job description currently stored for one application, so the
 * editor opens on what is actually there rather than on an empty box.
 *
 * `data.description` is `null` for an application with no posting snapshot --
 * not an error, and the common case: it is every email-imported row and every
 * hand-typed one. `data.hasPosting` says the same thing under the name the
 * dashboard already uses for it.
 */
export async function getJobDescription(applicationId: string): Promise<JobDescriptionResult> {
  let response: Response;
  try {
    response = await fetch(jobDescriptionUrl(applicationId));
  } catch {
    return { ok: false, status: 0 };
  }

  if (!response.ok) {
    return { ok: false, status: response.status };
  }

  try {
    const data = (await response.json()) as ApplicationJobDescriptionResponse;
    return { ok: true, data };
  } catch {
    return { ok: false, status: 0 };
  }
}

/**
 * Saves (or replaces) the job description on one application.
 *
 * CARRIES THE SERVER'S OWN 400 MESSAGE (readBadRequestMessage), for the
 * reason that helper's doc comment gives: the two refusals a real user can
 * actually provoke here are "description must not be empty" and "description
 * must be at most 50000 characters (got N)", and both are precisely
 * actionable. Replacing either with a generic "something went wrong" would
 * invite re-saving the identical rejected paste forever.
 */
export async function saveJobDescription(
  applicationId: string,
  description: string,
): Promise<JobDescriptionResult> {
  let response: Response;
  try {
    response = await fetch(jobDescriptionUrl(applicationId), {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ description }),
    });
  } catch {
    return { ok: false, status: 0 };
  }

  if (!response.ok) {
    return { ok: false, status: response.status, message: await readBadRequestMessage(response) };
  }

  try {
    const data = (await response.json()) as ApplicationJobDescriptionResponse;
    return { ok: true, data };
  } catch {
    return { ok: false, status: 0 };
  }
}
