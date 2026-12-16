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
 * alone (see draftFieldDefaults() below), and the thing to weigh case by
 * case if a future field's "it was missing" state has no single sensible
 * stand-in value that doesn't depend on another field -- see step 4 below,
 * which is NOT true of every field here today: d1cf7b0 is the counter-
 * example, not an instance of the easy case.
 *
 * ENFORCEMENT: DRAFT_FIELD_GUARDS and draftFieldDefaults() below are both
 * typed as exhaustive over `keyof PreferencesDraft`. Adding a field to the
 * interface above WITHOUT adding a matching entry to both is a compile
 * error, not a silent gap -- so the two things a future ticket must decide
 * (what shape is a valid value, what value stands in for "this draft
 * predates the field") are exactly the two things the compiler will refuse
 * to let it skip. TO ADD A FIELD SAFELY:
 *   1. Add it to the PreferencesDraft interface as a REQUIRED field, even
 *      if it feels optional. Optionality here is what the defaults map is
 *      FOR -- spelling the interface field itself as `field?: T` instead
 *      moves the compile error from the two maps below (where it names
 *      exactly what's missing) to wherever the field is read, pointing at
 *      the wrong line, and the fixes that make that error go away --
 *      `field?.`, `field!`, or loosening a type to allow `undefined` --
 *      each silently restore the gap this policy exists to close without
 *      ever adding the map entries.
 *   2. Add a type guard for it to DRAFT_FIELD_GUARDS.
 *   3. Add a default for it to draftFieldDefaults() -- the value an old
 *      draft that predates this field should behave as having, IF that
 *      value stands alone (doesn't depend on any other field's value in
 *      the same draft).
 *   4. If it DOESN'T stand alone -- the honest default is a function of
 *      a sibling field -- draftFieldDefaults() cannot express that: it is
 *      filled in before any other field is read, so it cannot see them.
 *      Give the field a default there that is merely VALID (compiles,
 *      passes its guard), then derive the real value AFTER the loop in
 *      normalizePreferencesDraft, from the other already-resolved fields
 *      -- but derive it on a NARROWED alias, `const draft = result as
 *      PreferencesDraft`, not on `result` itself: `result` is annotated
 *      Record<keyof PreferencesDraft, unknown>, so reading
 *      `result.titleInclude.length` is TS18046 ("of type 'unknown'").
 *      That failure is a compile error rather than silent wrongness, but
 *      it reads as "this derivation doesn't work", which is exactly the
 *      wrong nudge back toward guessing a constant. Overwrite on `draft`. Worked example (ticket d1cf7b0):
 *      the field means "the user emptied a previously non-empty title
 *      list on purpose"; for a draft written by today's shape (which
 *      doesn't carry that bit at all) the honest value is
 *      `result.titleInclude.length === 0 && result.titlesTouched`, a
 *      function of two other fields -- not a constant. A constant
 *      `false` resurrects bcbb1ee's bug (deliberately deleted chips
 *      brought back under a "restored" banner) for every draft already
 *      in flight at deploy; a constant `true` breaks every user who never
 *      touched titles. Neither compiles-and-is-wrong mistake shows up in
 *      this module's own tests -- only in a consumer's.
 * Nothing else in this module needs to change for the ADD case. RENAME and
 * REMOVE are different operations this policy does not cover -- see below.
 *
 * WORKED EXAMPLE, FOR REAL (ticket b5ab1b8): `newlyAddedTitles` below is
 * the first field actually added under this policy. It is the easy case
 * step 4 describes -- its value doesn't depend on any sibling field, so
 * `[]` (meaning "no chip is marked as having just arrived from a later
 * resume") stands alone as the default, exactly like a draft that never
 * carried the field at all. No step-4 derivation was needed.
 *
 * WORKED EXAMPLE, FOR REAL (ticket d1cf7b0): `titlesEmptiedByUser`, added
 * right below `titlesTouched` on the interface above, IS the step-4 hard
 * case this comment predicted before it was built -- its honest value
 * for a draft missing the field is `titleInclude.length === 0 &&
 * titlesTouched`, read off the narrowed `draft` alias AFTER the loop in
 * normalizePreferencesDraft, not a constant. See that field's own
 * interface comment and normalizePreferencesDraft's derivation for the
 * two wrong constants it avoids and why this derivation is only a
 * stand-in for a pre-existing draft's missing data, never a replacement
 * for the field's own stored value once a draft actually carries it.
 *
 * WHAT THIS POLICY DOES NOT COVER: renaming or repurposing a field in
 * place. Forward tolerance drops an unrecognised key and defaults a
 * missing one, so renaming a field silently converts every in-flight
 * draft's old value into the NEW field's default, under a banner telling
 * the user their changes were restored -- and PreferencesPage applies a
 * restored draft unconditionally and shows that banner regardless, so a
 * rename can overwrite real server state with empty defaults on the user's
 * next save. A version scheme would have caught this; a per-field default
 * cannot, because from this module's point of view a rename just looks
 * like one field disappearing and an unrelated one appearing. Never rename
 * or repurpose a field in place -- add a new one and leave the old one
 * readable (even if nothing reads it anymore) instead.
 */
/**
 * One title chip that a later resume's analysis added to an
 * already-curated title field, and the name of the resume it came from
 * (ticket b5ab1b8 -- Nicole's decision recorded on ticket 5d018d4's
 * comment thread: later resumes' suggested titles are auto-added exactly
 * like the first resume's, but visibly marked with which resume produced
 * them). `fromResumeName` is the resume's own display name (what "Add a
 * resume" was given, or its default "Resume N"), not a resume id -- the
 * UI's whole job here is to show that name back to the user, and holding
 * the id would mean re-looking it up every render for no benefit.
 */
export interface NewlyAddedTitle {
  title: string;
  fromResumeName: string;
}

export interface PreferencesDraft {
  titleInclude: string[];
  nearLocations: string[];
  remoteOk: boolean;
  expandNearbyCities: boolean;
  dataSources: DataSourceId[];
  minAnnualSalaryUsd: number | null;
  minAnnualSalaryDraft: string;
  titlesTouched: boolean;
  // Whether the user emptied a PREVIOUSLY NON-EMPTY titleInclude list by
  // their own action (removing every chip) -- ticket d1cf7b0. This is
  // NOT the same question titlesTouched above answers. titlesTouched
  // means "the field was touched at all" and goes true on a single
  // keystroke that is never committed into a chip (markTitlesTouched
  // fires on onDraftInput); that's the right answer for titlesTouched's
  // OWN job (PreferencesPage's Save gate: an analysis in flight must
  // stop blocking Save the moment the user shows any sign of interacting
  // with the field, uncommitted keystroke included -- see
  // suggestionsLoading's comment in PreferencesPage.tsx, UNCHANGED by
  // this ticket). But bcbb1ee's pre-fill-suppression guard was built on
  // titlesTouched too, and for THAT question -- "should an empty
  // titleInclude still be pre-filled from resume suggestions?" -- a
  // keystroke that never became a chip is not a decision at all, and
  // conflating the two meant a typo the user immediately deleted
  // silently and permanently suppressed suggestions that should have
  // arrived. This field is the narrower signal the suppression guard
  // actually needs: true only once titleInclude has gone from non-empty
  // to empty via handleTitleChange (an actual chip removal, by the user),
  // never merely from typing. PreferencesPage's pre-fill effect and the
  // suggestions retry loop's `prefillStillPossible` both read this
  // instead of titlesTouched; titlesTouched keeps doing exactly its
  // current job for the Save gate and nothing here changes that.
  //
  // Like titlesTouched, this never resets once true (not even via
  // discardDraft -- see that function's own comment on titlesTouched for
  // why: both are local interaction flags this visit, not form fields
  // Discard's job is to revert), and every read of it in PreferencesPage
  // is already paired with its own `titleInclude.length === 0` check, so
  // a later refill (the user types a title back in) just makes this
  // field irrelevant again rather than needing to be reset to false.
  //
  // See this module's header comment (FORWARD-TOLERANCE POLICY, step 4)
  // for how a draft written before this field existed restores it: NOT
  // the `false` default below taken at face value, but a derived value
  // computed after the loop in normalizePreferencesDraft.
  titlesEmptiedByUser: boolean;
  // Which of titleInclude's CURRENT chips are marked "just added from a
  // later resume", and which resume each came from (ticket b5ab1b8). Not
  // derived from titleInclude -- a chip can be in titleInclude without
  // being in here (typed by hand, loaded from the server, or added by an
  // earlier visit's merge whose marker has since been dropped on removal;
  // see PreferencesPage's handleTitleChange) -- so this has to round-trip
  // through the draft independently, same as titlesTouched above, or the
  // marker vanishes the instant a reload restores the rest of the draft.
  // Entries for a chip no longer present in titleInclude are meaningless
  // and are pruned eagerly (handleTitleChange, discardDraft) rather than
  // left to accumulate, but nothing here assumes that pruning is perfect
  // -- a render only ever shows a marker for a title that is in BOTH this
  // list and titleInclude.
  newlyAddedTitles: NewlyAddedTitle[];
}

/**
 * Per-field type guard, keyed by field name and exhaustive over
 * `keyof PreferencesDraft` (the mapped type below, not a plain
 * `Record<string, ...>`) so a field added to the interface above without a
 * matching guard here fails to compile. Used ONLY to validate a field that
 * is actually PRESENT in a stored draft -- a field the guard rejects still
 * invalidates the whole draft (see normalizePreferencesDraft below); a
 * field that's simply absent never reaches its guard at all and gets its
 * draftFieldDefaults() entry instead.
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
  titlesEmptiedByUser: (value): value is boolean => typeof value === "boolean",
  // Shape-only, same depth as every other array field above (titleInclude,
  // nearLocations, dataSources): this module validates "is it an array",
  // never each element's own fields. A malformed entry (missing `title` or
  // `fromResumeName`, or not an object at all) just renders no marker for
  // that chip -- see the render-time `title-chip-note` per-chip lookup,
  // which reads these fields defensively -- rather than invalidating the
  // whole draft over a field that never reaches the server either way.
  newlyAddedTitles: (value): value is NewlyAddedTitle[] => Array.isArray(value),
};

/**
 * Value substituted for a field that is MISSING from a stored draft --
 * i.e. the draft was written before that field existed. Exhaustive over
 * `keyof PreferencesDraft` via the `: PreferencesDraft` annotation itself,
 * so a field added to the interface without a default here fails to
 * compile. Each default is chosen to match what that field's absence
 * already meant before it existed: an empty list of cities/titles/data
 * sources, salary unset (both the parsed value and its draft text), the
 * two checkboxes off, `titlesTouched: false` -- exactly the "user hasn't
 * reached titles yet" reading PreferencesPage used before titlesTouched
 * was introduced, which is the correct reading for a draft old enough not
 * to carry it -- and `newlyAddedTitles: []`, which for a draft that old
 * means exactly what it means for a brand new one: no chip is marked as
 * having just arrived from a later resume.
 *
 * A FACTORY, deliberately, not a module-level constant object: this
 * module is per-user by design (see the privacy comment on
 * DRAFT_KEY_PREFIX below), so a constant object here would hand every
 * draft missing an array/object field -- and every OTHER user's restored
 * draft missing that same field -- the exact same array/object instance.
 * A consumer that ever mutates one in place (`.push`, for instance; none
 * does today) would silently corrupt this module's own defaults for the
 * rest of the page session, including the next signed-in user on a
 * shared browser. Calling this fresh on every normalizePreferencesDraft
 * invocation gives each restored draft its own instances. Not
 * `Object.freeze` instead: this is ESM strict mode, so a future mutating
 * consumer would throw outside this module's own try/catch, turning a
 * latent bug into a page crash rather than leaving it merely unreachable.
 */
function draftFieldDefaults(): PreferencesDraft {
  return {
    titleInclude: [],
    nearLocations: [],
    remoteOk: false,
    expandNearbyCities: false,
    dataSources: [],
    minAnnualSalaryUsd: null,
    minAnnualSalaryDraft: "",
    titlesTouched: false,
    // Merely a VALID placeholder (step 4 of the "add a field" recipe
    // above) -- this is NOT the value a draft missing this field
    // actually restores with. normalizePreferencesDraft overwrites this
    // default, after the loop below, with a value derived from
    // titleInclude and titlesTouched -- see this field's own comment on
    // the PreferencesDraft interface above for why a constant here would
    // be wrong in both directions.
    titlesEmptiedByUser: false,
    newlyAddedTitles: [],
  };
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
 * Narrows unknown, parsed JSON to a usable PreferencesDraft, filling in
 * defaults for any field that is simply ABSENT (see the module comment's
 * forward-tolerance policy above) and rejecting the draft WHOLE if any
 * PRESENT field is the wrong type, or if the parsed value isn't a plain
 * object at all (a bare JSON array, string, number, boolean or null).
 * This is deliberately still only a SHAPE check (right fields, right
 * top-level types), the same depth GET /preferences' own response gets in
 * PreferencesPage's load effect (see its `?? []` / `?? false` guards) --
 * not a full runtime schema validation. A value that fails the TOP-LEVEL
 * shape check (not a plain object), or has any recognised field present
 * with the wrong type, is rejected WHOLE and treated as "no draft" -- see
 * loadPrefsDraft below. A value from some future, incompatible shape of
 * this type is NOT necessarily in that bucket, though: unrecognised keys
 * are silently ignored (there is no fourth, "unknown key" case -- only
 * absent, present-and-valid, and present-and-wrong-type), so a draft
 * carrying extra fields this version of the module doesn't know about IS
 * partially applied -- every key it does recognise is taken, and only the
 * keys it doesn't are dropped. That is deliberate: it is the shape a
 * rollback, or a stale cached bundle on an old tab, produces, and it's
 * the same forward-tolerant handling as a field that's simply missing,
 * just from the other direction.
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
  // draftFieldDefaults() default -- both are valid PreferencesDraft[K]s.
  const result: Record<keyof PreferencesDraft, unknown> = draftFieldDefaults();
  for (const key of Object.keys(DRAFT_FIELD_GUARDS) as (keyof PreferencesDraft)[]) {
    // Object.hasOwn, not `candidate[key] === undefined`: `candidate[key]`
    // reads through the prototype chain, so for ANY JSON-parsed object
    // `candidate["constructor"]`, `["toString"]`, `["valueOf"]` and
    // `["hasOwnProperty"]` are all functions, never `undefined` -- a
    // future field named after one of those Object.prototype members
    // would take the present-but-wrong-type branch below for every
    // stored draft and reject all of them whole, which is exactly the
    // failure this ticket exists to close, and the compiler cannot catch
    // it. hasOwn makes "absent" an explicit own-property check instead of
    // a coincidence of what happens to be on the prototype.
    if (!Object.hasOwn(candidate, key)) continue; // absent -> keep the default already in `result`
    const raw = candidate[key];
    if (!DRAFT_FIELD_GUARDS[key](raw)) return null; // present but wrong type -> reject the whole draft
    result[key] = raw;
  }
  // Narrowed alias, per this module's header comment (step 4 of the "add a
  // field" recipe): every key above is either a value DRAFT_FIELD_GUARDS
  // already accepted, or its draftFieldDefaults() default, so the cast is
  // sound -- and reading `draft.titleInclude.length` below needs it, since
  // `result` itself is typed `Record<keyof PreferencesDraft, unknown>` and
  // would make that read TS18046 ("of type 'unknown'").
  const draft = result as PreferencesDraft;
  // titlesEmptiedByUser (ticket d1cf7b0) does NOT stand alone -- see its
  // own comment on the PreferencesDraft interface above. Only overridden
  // when the stored draft never carried the field at all (predates this
  // ticket): a draft that DOES carry it was written by code that tracks
  // the real user action, and that stored value must win, not be
  // second-guessed by a derivation meant only to stand in for data that
  // was never recorded. The derivation itself is explicitly the SAFE
  // (not merely plausible) choice for a pre-existing draft:
  // `titleInclude.length === 0 && titlesTouched` treats "field touched at
  // all AND currently empty" as "emptied on purpose" for every draft
  // already in flight at deploy, which is the only reading that can
  // never resurrect a deliberately emptied list (titlesTouched false
  // there is impossible). It is not perfect going forward -- an old
  // draft that only ever had an uncommitted keystroke looks identical in
  // stored shape to one that had a chip removed, and this derivation
  // reads both as "emptied on purpose" -- but that ambiguity exists only
  // in data written before this field did; every draft saved by the
  // patched component carries the field's own precise value and never
  // reaches this branch.
  if (!Object.hasOwn(candidate, "titlesEmptiedByUser")) {
    draft.titlesEmptiedByUser = draft.titleInclude.length === 0 && draft.titlesTouched;
  }
  return draft;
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
