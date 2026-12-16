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
 *
 * ---------------------------------------------------------------------
 * FORWARD-TOLERANCE POLICY (ticket db2bfa0)
 * ---------------------------------------------------------------------
 * `titlesTouched` above is also the demonstrated failure mode this policy
 * exists to close: adding it to this interface made every draft written
 * before that change fail validation WHOLE, because the old validator
 * required every field to be present. A user mid-edit when that shipped
 * had their entire draft -- cities, salary, data sources, everything --
 * discarded on their next load, for a field they never knew existed. Two
 * more tickets (b5ab1b8, d1cf7b0) are queued to add fields to this exact
 * interface, so "require every field" has to stop being how this module
 * decides a stored draft is usable.
 *
 * The fix: a field that is MISSING from a stored draft (because it was
 * written before that field existed) gets a declared DEFAULT instead of
 * invalidating the draft; a field that is PRESENT but the wrong type is
 * still treated as corruption and invalidates the whole draft, exactly as
 * before. "Missing" and "wrong type" are different signals -- the first is
 * what every future schema change looks like from an old draft's
 * perspective, the second is what garbage looks like -- and only the first
 * one should be forgiven.
 *
 * REJECTED ALTERNATIVE: a `version` field with a migrate-forward function
 * per version bump. That's the more conventional answer, and it would
 * work, but it is worse ergonomics for exactly the situation this module
 * is in: two tickets, b5ab1b8 and d1cf7b0, are queued to each add ONE field
 * to this interface, independently, and CLAUDE.md's own orchestration rules
 * already name the failure mode a version scheme would reintroduce here --
 * two tickets dispatched without visibility into each other picking the
 * same next version number, exactly like the migration-timestamp collision
 * recorded there. A migration function also has to be WRITTEN and ordered
 * relative to every other migration, for every single field addition,
 * forever -- work a one-line default does not need. Optional-field-with-
 * default has no version number to collide on and no migration chain to
 * order: each addition is a fully independent, commutative change to this
 * module. The trade is that a default must make semantic sense standing
 * alone (see DRAFT_FIELD_DEFAULTS below) -- true of every field here today,
 * and the thing to weigh case by case if a future field's "it was missing"
 * state has no sensible stand-in value.
 *
 * ENFORCEMENT: DRAFT_FIELD_GUARDS and DRAFT_FIELD_DEFAULTS below are both
 * typed as exhaustive over `keyof PreferencesDraft`. Adding a field to the
 * interface above WITHOUT adding a matching entry to both is a compile
 * error, not a silent gap -- so the two things a future ticket must decide
 * (what shape is a valid value, what value stands in for "this draft
 * predates the field") are exactly the two things the compiler will refuse
 * to let it skip. TO ADD A FIELD SAFELY:
 *   1. Add it to the PreferencesDraft interface.
 *   2. Add a type guard for it to DRAFT_FIELD_GUARDS.
 *   3. Add a default for it to DRAFT_FIELD_DEFAULTS -- the value an old
 *      draft that predates this field should behave as having.
 * Nothing else in this module needs to change.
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
 * Per-field type guard, keyed by field name and exhaustive over
 * `keyof PreferencesDraft` (the mapped type below, not a plain
 * `Record<string, ...>`) so a field added to the interface above without a
 * matching guard here fails to compile. Used ONLY to validate a field that
 * is actually PRESENT in a stored draft -- a field the guard rejects still
 * invalidates the whole draft (see normalizePreferencesDraft below); a
 * field that's simply absent never reaches its guard at all and gets its
 * DRAFT_FIELD_DEFAULTS entry instead.
 */
const DRAFT_FIELD_GUARDS: {
  [K in keyof PreferencesDraft]: (value: unknown) => value is PreferencesDraft[K];
} = {
  titleInclude: (value): value is string[] => Array.isArray(value),
  nearLocations: (value): value is string[] => Array.isArray(value),
  remoteOk: (value): value is boolean => typeof value === "boolean",
  expandNearbyCities: (value): value is boolean => typeof value === "boolean",
  dataSources: (value): value is DataSourceId[] => Array.isArray(value),
  minAnnualSalaryUsd: (value): value is number | null =>
    value === null || typeof value === "number",
  minAnnualSalaryDraft: (value): value is string => typeof value === "string",
  titlesTouched: (value): value is boolean => typeof value === "boolean",
};

/**
 * Value substituted for a field that is MISSING from a stored draft --
 * i.e. the draft was written before that field existed. Exhaustive over
 * `keyof PreferencesDraft` via the `: PreferencesDraft` annotation itself,
 * so a field added to the interface without a default here fails to
 * compile. Each default is chosen to match what that field's absence
 * already meant before it existed: an empty list of cities/titles/data
 * sources, salary unset (both the parsed value and its draft text), the
 * two checkboxes off, and `titlesTouched: false` -- exactly the "user
 * hasn't reached titles yet" reading PreferencesPage used before
 * titlesTouched was introduced, which is the correct reading for a draft
 * old enough not to carry it.
 */
const DRAFT_FIELD_DEFAULTS: PreferencesDraft = {
  titleInclude: [],
  nearLocations: [],
  remoteOk: false,
  expandNearbyCities: false,
  dataSources: [],
  minAnnualSalaryUsd: null,
  minAnnualSalaryDraft: "",
  titlesTouched: false,
};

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
 * Narrows unknown, parsed JSON to a usable PreferencesDraft, filling in
 * defaults for any field that is simply ABSENT (see the module comment's
 * forward-tolerance policy above) and rejecting the draft WHOLE if any
 * PRESENT field is the wrong type, or if the parsed value isn't a plain
 * object at all (a bare JSON array, string, number, boolean or null).
 * This is deliberately still only a SHAPE check (right fields, right
 * top-level types), the same depth GET /preferences' own response gets in
 * PreferencesPage's load effect (see its `?? []` / `?? false` guards) --
 * not a full runtime schema validation. A value that fails this (garbage,
 * a hand-edited localStorage entry, a draft from some future and
 * incompatible shape of this type) is treated as "no draft", never
 * partially applied -- see loadPrefsDraft below.
 */
function normalizePreferencesDraft(value: unknown): PreferencesDraft | null {
  if (typeof value !== "object" || value === null) return null;
  if (Array.isArray(value)) return null;
  const candidate = value as Record<string, unknown>;
  // `Record<keyof PreferencesDraft, unknown>`, not `PreferencesDraft`, while
  // it's being built -- `result[key] = raw` below is otherwise a type error:
  // `key` is a union of every field name here, not one statically-known
  // field, so TS can't carry DRAFT_FIELD_GUARDS[key]'s narrowing of `raw`
  // through to PreferencesDraft[K] for that same key. Assigning into an
  // `unknown`-valued slot sidesteps that without an `as any`; the cast to
  // PreferencesDraft on return is sound because every key was either copied
  // from a value DRAFT_FIELD_GUARDS[key] already accepted, or left at its
  // DRAFT_FIELD_DEFAULTS default -- both are valid PreferencesDraft[K]s.
  const result: Record<keyof PreferencesDraft, unknown> = { ...DRAFT_FIELD_DEFAULTS };
  for (const key of Object.keys(DRAFT_FIELD_GUARDS) as (keyof PreferencesDraft)[]) {
    const raw = candidate[key];
    if (raw === undefined) continue; // absent -> keep the default already in `result`
    if (!DRAFT_FIELD_GUARDS[key](raw)) return null; // present but wrong type -> reject the whole draft
    result[key] = raw;
  }
  return result as PreferencesDraft;
}

/**
 * Reads the given user's draft, or `null` if there is none, it doesn't
 * parse as JSON, it parses to something that doesn't look like a draft
 * (see normalizePreferencesDraft above), or localStorage itself throws --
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
    return normalizePreferencesDraft(parsed);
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
