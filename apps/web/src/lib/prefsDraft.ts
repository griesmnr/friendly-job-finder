import type { DataSourceId } from "@friendly-job-finder/shared";

/**
 * In-progress PreferencesPage form state, persisted to localStorage so a
 * reload never silently discards typing the user hasn't clicked "Save
 * search preferences" for yet (ticket bcbb1ee). The incident this exists
 * for: Nicole lost cities, the nearby-cities checkbox, the remote
 * checkbox, salary and data sources to a PM-triggered Vite full-page
 * reload mid-edit, with nothing ever saved to the server -- GET
 * /preferences' own [] -deps load effect in PreferencesPage.tsx then
 * repopulated the page from the server, which for a never-saved user is
 * empty, so the page looked exactly like it had thrown her work away.
 *
 * Deliberately NOT the same shape as SearchPreferencesResponse
 * (@friendly-job-finder/shared): minAnnualSalaryDraft has no server-side
 * counterpart at all -- it's the raw, possibly-invalid text the user
 * typed, kept separate in PreferencesPage's own state from
 * minAnnualSalaryUsd (the last successfully-parsed value, which is what
 * actually gets sent to the server) -- and this type omits fields a draft
 * never needs to carry (`configured`, `nearbyCityWarnings`): both are
 * server-computed facts about the last load/save round-trip, never
 * something a draft restores.
 *
 * `titlesTouched` is NOT a form field -- it never appears on screen -- but
 * it is part of the draft anyway, added by the bcbb1ee adversarial review's
 * one blocking finding. Without it, a draft can only say WHAT titleInclude
 * is, never WHY it's empty, and PreferencesPage's pre-fill effect reads an
 * empty titleInclude as "the user hasn't reached titles yet" and refills it
 * from resume suggestions. That reading is correct for a user who never
 * touched the field, and wrong -- silently undoing a deliberate action --
 * for one who populated it (from suggestions or by hand) and then removed
 * every chip on purpose. Both end up with the same `titleInclude: []`; only
 * `titlesTouched` tells them apart, so it has to survive the round trip
 * through this module exactly like the fields that are actually rendered.
 */
export interface PreferencesDraft {
  titleInclude: string[];
  nearLocations: string[];
  remoteOk: boolean;
  expandNearbyCities: boolean;
  dataSources: DataSourceId[];
  minAnnualSalaryUsd: number | null;
  minAnnualSalaryDraft: string;
  titlesTouched: boolean;
}

/**
 * localStorage key prefix. KEYED PER SIGNED-IN USER -- this is the
 * privacy requirement ticket bcbb1ee calls out as the most important
 * correctness property here, not a nicety: a browser can be shared by
 * more than one person (this app is multi-user from the start, see
 * CLAUDE.md), and a draft key that didn't include the user id would show
 * whoever signs in next on that browser the PREVIOUS signed-in user's
 * unsaved typing the moment they load this page -- before they've typed
 * anything themselves, with no action on their part that could have
 * caused it. Every function below takes the signed-in user's id as an
 * explicit, required parameter rather than reading it from some ambient
 * global, so there is no code path in this module that can touch an
 * unscoped key by accident -- including an empty-string userId, which
 * draftKey below rejects itself rather than leaving that guard to live
 * only in whichever component happens to call this module (bcbb1ee review
 * finding: it used to live solely in PreferencesPage.tsx, which made this
 * paragraph's claim true of that one caller and false of this module's own
 * boundary). Latent today -- real Postgres-issued session user ids are
 * never empty -- but ticket 5d018d4 adds a second caller to this exact
 * module next, and the guard needs to hold regardless of how many callers
 * there end up being.
 */
const DRAFT_KEY_PREFIX = "friendly-job-finder:prefs-draft:";

/**
 * Builds the storage key for a user's draft, or `null` for an empty-string
 * `userId` -- which must never produce a key at all, not even the bare
 * `DRAFT_KEY_PREFIX` with nothing appended (that bare prefix IS an
 * unscoped key: every signed-out-ish/malformed-session caller already
 * treats "" the same as "no user", so the key this function would
 * otherwise return is reachable by any of them, not just a userId that
 * happens to be deliberately empty). Every public function below checks
 * for `null` before touching localStorage.
 */
function draftKey(userId: string): string | null {
  return userId === "" ? null : `${DRAFT_KEY_PREFIX}${userId}`;
}

/**
 * Narrows unknown, parsed JSON to PreferencesDraft. Deliberately only a
 * SHAPE check (right fields, right top-level types), the same depth GET
 * /preferences' own response gets in PreferencesPage's load effect (see
 * its `?? []` / `?? false` guards) -- not a full runtime schema
 * validation. A value that fails this (an old draft from a future,
 * incompatible version of this page; a hand-edited localStorage entry;
 * plain garbage) is treated as "no draft", never partially applied --
 * see loadPrefsDraft below.
 */
function isPreferencesDraft(value: unknown): value is PreferencesDraft {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Record<string, unknown>;
  return (
    Array.isArray(candidate.titleInclude) &&
    Array.isArray(candidate.nearLocations) &&
    typeof candidate.remoteOk === "boolean" &&
    typeof candidate.expandNearbyCities === "boolean" &&
    Array.isArray(candidate.dataSources) &&
    (candidate.minAnnualSalaryUsd === null || typeof candidate.minAnnualSalaryUsd === "number") &&
    typeof candidate.minAnnualSalaryDraft === "string" &&
    typeof candidate.titlesTouched === "boolean"
  );
}

/**
 * Reads the given user's draft, or `null` if there is none, it doesn't
 * parse as JSON, it parses to something that doesn't look like a draft
 * (see isPreferencesDraft above), or localStorage itself throws --
 * private browsing, cleared site data, a browser that blocks site data
 * entirely (ticket bcbb1ee's explicit requirement). Never throws: every
 * failure mode here is "behave exactly as if there were no draft",
 * matching the ticket's own "no draft present = behaviour identical to
 * today" acceptance criterion rather than inventing a new error state
 * for PreferencesPage to handle.
 */
export function loadPrefsDraft(userId: string): PreferencesDraft | null {
  try {
    const key = draftKey(userId);
    if (key === null) return null;
    const raw = window.localStorage.getItem(key);
    if (raw === null) return null;
    const parsed: unknown = JSON.parse(raw);
    return isPreferencesDraft(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Overwrites the given user's draft. Guarded the same way as
 * loadPrefsDraft above -- a write that throws (quota exceeded, blocked
 * storage) is swallowed, never thrown back at the caller: losing this
 * safety net must never break the page the net exists to protect.
 */
export function savePrefsDraft(userId: string, draft: PreferencesDraft): void {
  try {
    const key = draftKey(userId);
    if (key === null) return;
    window.localStorage.setItem(key, JSON.stringify(draft));
  } catch {
    // Ignored -- see module comment above.
  }
}

/**
 * Removes the given user's draft. Called by PreferencesPage once a save
 * actually succeeds (a stale draft must never shadow what was just
 * saved) and once a session is known to have ended (so a draft doesn't
 * sit in storage indefinitely past the visit it was written for). Guarded
 * like the other two functions.
 */
export function clearPrefsDraft(userId: string): void {
  try {
    const key = draftKey(userId);
    if (key === null) return;
    window.localStorage.removeItem(key);
  } catch {
    // Ignored -- see module comment above.
  }
}
