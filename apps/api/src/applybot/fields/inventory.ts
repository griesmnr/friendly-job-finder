import type { Locator, Page } from "playwright";
import {
  type DomProbeResult,
  type LabelQuery,
  type RawControlRecord,
  type UnaddressableRecord,
  buildEnumerateScript,
  buildLabelScript,
} from "../ats/dom-probe.js";
import type { AtsAdapter, AtsVendor } from "../ats/types.js";
import { ATS_ADAPTERS } from "../ats/vendor.js";
import type { ControlKind, FieldInventory, InventoryControl, InventoryOption } from "./types.js";
import { BOT_CHECK_NAME_TOKENS, normalizeForOptionMatch } from "./vocabulary.js";

/**
 * LAYER 2 (design docs/applybot-form-filling.md §3): the field inventory,
 * read from the RENDERED DOM. Ticket 4a812f0, child #4.
 *
 * Child #2 (1a7b0e8) defined `FieldInventory` and planned against
 * hand-written JSON. This is the reader that produces one from a real
 * page, and the contract it has to keep is quoted here because getting it
 * wrong is invisible downstream:
 *
 *   "`controlId` is the extractor's own handle -- never the page's `id`.
 *   Duplicate `id`s are legal in practice and common in embedded boards
 *   and multi-section forms, and a selector that resolves to the wrong
 *   one of two is NOT caught by read-back verification: read-back checks
 *   'what I typed is in the element I typed into', not 'that element is
 *   the one the plan meant'."
 *
 * Three separate things follow from that, and all three are enforced
 * here rather than assumed:
 *
 *  1. `controlId` is a COUNTER (`ctl-1`, `ctl-2`, ...). It is not derived
 *     from the page's `id`, `name`, label or position, so no page can
 *     make two controls share one.
 *  2. Every control keeps a positional path that was re-resolved and
 *     re-verified as unique IN THE PAGE (dom-probe.ts's `uniquePath`),
 *     plus a FINGERPRINT of the element that path pointed at.
 *     `resolveControl()` re-checks both at use time: one element, and the
 *     same element. Cardinality alone is not enough and the reason is
 *     written out above `assertHandleIdentity` -- it was a real defect in
 *     this ticket's first draft, not a precaution.
 *  3. Uniqueness is ASSERTED, not assumed: `assertUniqueHandles` throws
 *     if two controls ever share an element, and an element the page
 *     could not path uniquely throws rather than disappearing.
 *
 * And one thing that follows from the DUPLICATE ID case specifically,
 * which is subtler than it looks: a duplicated `id` does not only confuse
 * our selectors, it poisons the browser's own `label[for]` association.
 * Every `<label for="email">` in the document associates with the FIRST
 * element of that id, so the second control's question silently becomes
 * the first control's question -- a desired-salary answer typed into the
 * box labelled "current salary", with every later check passing. So id
 * association is used only when the id is unique in the document
 * (dom-probe.ts's rung 3), and the label falls back to the field wrapper
 * otherwise.
 *
 * WHAT IS IN THE INVENTORY, exactly: `controlId`, kind, the page's `id`
 * and `name` AS DATA NOT IDENTITY, `autocomplete`, requiredness, label
 * text, the option list, `accept`, `maxlength`. Nothing else. No HTML, no
 * scripts, no page prose. The measured ratio (~500-650 tokens against
 * 21k-184k for the raw page) is why layer 4 is affordable AND why it is
 * not handed the injection surface, so adding a field here is not a free
 * convenience. A test pins the shape.
 */

/**
 * What the element at a handle's path WAS when the inventory was read.
 * Re-checked every time the handle is used -- see `resolveControl`.
 *
 * All five are already in `RawControlRecord`; none of them is identity
 * (the page's `id` and `name` are data, design §3 layer 2), and that is
 * exactly why they work here: this is not "find the element by its name",
 * it is "the element I am about to hand back had better still be the one
 * I measured".
 */
export interface ControlFingerprint {
  tag: "input" | "select" | "textarea";
  /** Lowercased `type`, defaulted to "text" for an input; null otherwise. */
  type: string | null;
  domId: string | null;
  domName: string | null;
  /**
   * The `value` ATTRIBUTE. Compared at use time ONLY for a radio or
   * checkbox, where it is the option's identity -- React 18 rewrites it
   * on a controlled text input, so comparing it there fails a read-back
   * that is perfectly fine. See `assertHandleIdentity`.
   */
  optionValue: string | null;
}

/** The page-side address of one control, kept beside the inventory. */
export interface ControlHandleMember {
  /** A `:nth-child` path, unique at extraction time. */
  selector: string;
  /**
   * The `value` ATTRIBUTE this option carries, RAW -- `null` when the
   * markup has none. This is the DOM's own answer and not a lookup key;
   * `optionKeyOf` below is the lookup key. Keeping the two apart is this
   * ticket (9e2933a); see that function's note.
   */
  optionValue: string | null;
  /** What that path pointed AT. Verified again at use time. */
  fingerprint: ControlFingerprint;
}

/**
 * HTML's own default for a checkbox/radio with no `value` attribute: the
 * browser submits the string `on`. Every measured Ashby radio ships this
 * way (28 radio/checkbox inputs in the committed capture, 0 with a
 * `value=`), so this is the normal case on one of the three ATSes and not
 * a corner.
 */
export const UNVALUED_OPTION_SUBMITS = "on";

/**
 * THE KEY AN OPTION IS ADDRESSED BY, and the whole of ticket 9e2933a.
 *
 * `optionsFor` publishes `options[].value` with the `?? "on"` fallback
 * applied, and the plan then carries that published string back as the
 * option it chose. The handle member kept the RAW attribute, so
 * `resolveControl` was comparing a fallback-applied string against an
 * un-fallback-applied one: `null !== "on"` for every member of every
 * Ashby radio group, and the lookup failed UNCONDITIONALLY -- not for an
 * edge case, for every plan-chosen option on that whole vendor.
 *
 * The fix is that both sides now go through this one function, so there
 * is no second expression left to drift. The fingerprint is deliberately
 * NOT keyed this way: it is compared against `getAttribute("value")`,
 * which really is `null` on an unvalued option, and applying the fallback
 * there would make an unchanged page look like a changed one.
 */
export function optionKeyOf(member: ControlHandleMember): string {
  return member.optionValue ?? UNVALUED_OPTION_SUBMITS;
}

export interface ControlHandle {
  controlId: string;
  /** One member, except for a radio/checkbox group, which has one per option. */
  members: ControlHandleMember[];
}

export interface ExtractedInventory {
  inventory: FieldInventory;
  /** controlId -> how to reach it. Deliberately NOT part of the inventory. */
  handles: Map<string, ControlHandle>;
}

/**
 * The extractor could not address a control uniquely, two controls
 * resolved to one element, or a handle no longer reaches the element it
 * was read from. A hard failure in every case: design §3.1's read-back
 * verification cannot catch a handle that resolved to the wrong element,
 * so an inventory that is not provably one-to-one must not be planned
 * against, and a handle that has stopped being one-to-one must not be
 * filled through.
 */
export class ControlUniquenessError extends Error {
  constructor(details: string) {
    super(`ApplyBot could not address this form's controls one-to-one: ${details}`);
    this.name = "ControlUniquenessError";
  }
}

/** Grouped control records, before labels are resolved. Exported for tests. */
export interface ControlGroup {
  members: RawControlRecord[];
  kind: ControlKind;
}

// --------------------------------------------------------------------------
// Which elements are fields
// --------------------------------------------------------------------------

/** `type` values that are buttons, not answers. */
const NON_FIELD_INPUT_TYPES = new Set(["submit", "button", "reset", "image"]);

function isBotCheckRecord(record: RawControlRecord): boolean {
  const haystack = normalizeForOptionMatch(`${record.domName ?? ""} ${record.domId ?? ""}`);
  return BOT_CHECK_NAME_TOKENS.some((token) => haystack.includes(normalizeForOptionMatch(token)));
}

/**
 * Exported because this is the rule that decides what the user is ever
 * asked about, and it is tested directly.
 *
 * MEASURED CASES THIS HAS TO GET RIGHT, all three from the committed
 * fixtures:
 *
 *  - Greenhouse ships NINE validation decoys of the shape
 *    `<input required tabindex="-1" aria-hidden="true">`, one per
 *    required react-select combobox (measured on the committed fixture;
 *    an earlier draft of this comment said seven, which was a guess).
 *    Including them invents nine anonymous required fields, and the plan
 *    then stops the user nine times for questions that do not exist.
 *  - Greenhouse's and Ashby's RESUME inputs are visually hidden behind an
 *    "Attach" button -- Ashby's renders at one pixel square. They are
 *    real, they are the single most important control on the form, and a
 *    rule that drops zero-size or offscreen elements drops them. So size
 *    is never a reason to exclude; display:none / visibility:hidden is.
 *  - Lever's hCaptcha response and Greenhouse's/Ashby's reCAPTCHA
 *    response are a hidden input and a display:none textarea. They are
 *    kept DESPITE being hidden, because design 6.3 wants the plan to
 *    refuse a bot check explicitly rather than meet an anonymous text box.
 */
export function isFieldRecord(record: RawControlRecord): boolean {
  if (isBotCheckRecord(record)) return true;
  if (record.disabled) return false;
  if (record.ariaHidden) return false;
  if (record.styleHidden) return false;
  if (record.tag === "input") {
    const type = record.type ?? "text";
    if (type === "hidden") return false;
    if (NON_FIELD_INPUT_TYPES.has(type)) return false;
  }
  return true;
}

// --------------------------------------------------------------------------
// Grouping
// --------------------------------------------------------------------------

/**
 * A radio group is ONE question with several options, not several
 * questions -- grouped by the field they post to, which in HTML is
 * (owning form, `name`).
 *
 * `type` is part of the key as well as `name`. The motivation first
 * written here was wrong and is corrected rather than deleted, because
 * mutation testing is what found it: the claim was that Lever's pronouns
 * card (nine `<input type="checkbox" name="pronouns">` beside an `<input
 * type="text" name="pronouns">`) needs it. It does not -- only radios and
 * checkboxes are groupable at all, so the text box is already excluded a
 * few lines below, and dropping `type` from the key changed nothing about
 * that form. Removing it from the key survived the whole suite until this
 * sentence was written.
 *
 * What `type` really buys is the one case where BOTH sides are groupable:
 * a radio and a checkbox sharing a name in the same form. That is invalid
 * HTML and no measured vendor ships it, but it is a shape a page can
 * present, and merging the two would produce one control whose members
 * are operated in two incompatible ways -- a radio's members are mutually
 * exclusive and a checkbox group's are not, which is the difference
 * between picking one answer and picking several.
 *
 * Grouping is the one place this reader deliberately maps several
 * elements to one `controlId`, so it is worth saying how that differs
 * from the collapse the ticket forbids: these elements are the SAME
 * server-side field by HTML's own rules, and every one of them keeps its
 * own verified-unique path in the handle. Two controls are never made
 * indistinguishable; one control is allowed several radio buttons.
 */
export function groupControlRecords(records: readonly RawControlRecord[]): ControlGroup[] {
  const groups: ControlGroup[] = [];
  const byKey = new Map<string, ControlGroup>();

  for (const record of records) {
    const type = record.tag === "input" ? (record.type ?? "text") : null;
    const groupable =
      (type === "radio" || type === "checkbox") &&
      record.domName !== null &&
      record.domName !== "" &&
      !isBotCheckRecord(record);
    if (!groupable) {
      groups.push({ members: [record], kind: classifyKind(record, 1) });
      continue;
    }
    const key = `${record.formSelector ?? "-"} ${type} ${record.domName}`;
    const existing = byKey.get(key);
    if (existing) {
      existing.members.push(record);
      existing.kind = classifyKind(record, existing.members.length);
      continue;
    }
    const group: ControlGroup = { members: [record], kind: classifyKind(record, 1) };
    byKey.set(key, group);
    groups.push(group);
  }
  return groups;
}

/**
 * The inventory's kinds are "how is this ANSWERED", deliberately coarser
 * than the DOM (fields/types.ts). A lone radio is still a radio group --
 * a radio is never a standalone yes/no -- while a lone checkbox IS the
 * boolean it looks like.
 */
function classifyKind(record: RawControlRecord, memberCount: number): ControlKind {
  if (isBotCheckRecord(record)) return "bot_check";
  if (record.tag === "textarea") return "textarea";
  if (record.tag === "select") return record.multiple ? "multi_select" : "select";
  const type = record.type ?? "text";
  if (type === "radio") return "radio_group";
  if (type === "checkbox") return memberCount > 1 ? "multi_select" : "checkbox";
  if (type === "file") return "file";
  if (type === "password") return "password";
  if (type === "email") return "email";
  if (type === "tel") return "tel";
  if (type === "url") return "url";
  if (type === "number" || type === "range") return "number";
  if (type === "date" || type === "datetime-local" || type === "month") return "date";
  // A combobox is a text box that offers a list. The role is the only
  // signal: Greenhouse's and Ashby's are `<input type="text"
  // role="combobox">` with the options rendered only once opened.
  if (record.role === "combobox") return "combobox";
  // ...and the one measured widget that is a combobox in behaviour while
  // announcing nothing at all (ticket `20576dc`). It reaches here as a
  // bare `<input type="text">` with no role and no aria-*, so the line
  // above cannot see it; the adapter names it instead. Classified the
  // same as a declared combobox deliberately -- what follows from it is
  // identical, and `optionsAreFetched` carries the one difference.
  if (record.fetchedOptions) return "combobox";
  return "text";
}

/**
 * `required`, `aria-required="true"` (both read in the page), or a
 * required marker in the rendered label -- which is how Lever says it, in
 * a span with no attribute anywhere on the input.
 *
 * `*` counts only at the end of the label, because a bare asterisk
 * appears inside real question text; the heavy asterisk is a dedicated
 * marker and counts anywhere.
 */
export function labelMarksRequired(label: string): boolean {
  return /[✱＊]/.test(label) || /\*\s*$/.test(label.trim());
}

// --------------------------------------------------------------------------
// Building the inventory
// --------------------------------------------------------------------------

function optionsFor(group: ControlGroup): InventoryOption[] | undefined {
  const primary = group.members[0];
  if (group.kind === "select" || group.kind === "multi_select") {
    if (primary.selectOptions !== null) {
      return primary.selectOptions.map((option) => ({ value: option.value, label: option.label }));
    }
  }
  if (group.kind === "radio_group" || group.kind === "multi_select") {
    return group.members.map((member) => ({
      // HTML's own default for a value-less checkbox/radio. THE SAME
      // CONSTANT the handle's lookup key uses -- see `optionKeyOf`. The
      // two having been written out separately is what 9e2933a was.
      value: member.optionValue ?? UNVALUED_OPTION_SUBMITS,
      label: member.optionLabel,
    }));
  }
  // A combobox's options are not in the DOM until its flyout is opened,
  // which is an interaction and so child #5's half of the boundary.
  // Design 3.1 already expects this; fields/plan.ts asks rather than
  // guesses when a choice control has no options.
  return undefined;
}

function fingerprintOf(record: RawControlRecord): ControlFingerprint {
  return {
    tag: record.tag,
    type: record.tag === "input" ? (record.type ?? "text") : null,
    domId: record.domId,
    domName: record.domName,
    optionValue: record.optionValue,
  };
}

/**
 * Pure. Takes the grouped records and the one visible label per group
 * that the page resolved, and produces the inventory plus its handles.
 */
export function buildInventory(
  groups: readonly ControlGroup[],
  labels: readonly string[],
  vendor: AtsVendor | null,
): ExtractedInventory {
  if (labels.length !== groups.length) {
    throw new ControlUniquenessError(
      `the page returned ${labels.length} labels for ${groups.length} control groups`,
    );
  }
  const controls: InventoryControl[] = [];
  const handles = new Map<string, ControlHandle>();

  groups.forEach((group, index) => {
    const primary = group.members[0];
    // THE HANDLE IS A COUNTER. Nothing about the page contributes to it,
    // so nothing about the page can make two controls share one.
    const controlId = `ctl-${index + 1}`;
    const visibleLabel = labels[index];
    const options = optionsFor(group);

    // ABSENT OPTIONAL FIELDS ARE OMITTED, NOT WRITTEN AS null. Every one
    // of these is optional in fields/types.ts, and every consumer in
    // fields/ already reads them as `control.domId ?? ""`. The reason to
    // bother: the inventory's whole justification is its size against the
    // raw page, and on the measured Greenhouse form seven always-present
    // null/false fields cost about 95 characters per control across 26
    // controls -- a quarter of the serialised inventory, carrying no
    // information at all. Design 3's "adding a field is not a free
    // convenience" cuts both ways.
    const control: InventoryControl = {
      controlId,
      kind: group.kind,
      required:
        group.members.some((member) => member.requiredAttr) || labelMarksRequired(visibleLabel),
      visibleLabel,
    };
    if (primary.accessibleName !== null) control.accessibleName = primary.accessibleName;
    if (primary.domId !== null) control.domId = primary.domId;
    if (primary.domName !== null) control.domName = primary.domName;
    if (primary.autocomplete !== null) control.autocomplete = primary.autocomplete;
    if (primary.maxLength !== null) control.maxLength = primary.maxLength;
    if (primary.accept !== null) control.accept = primary.accept;
    if (group.members.some((member) => member.checked)) control.preChecked = true;
    if (options !== undefined) control.options = options;
    // The PRIMARY member's reading, like every other field above it: a
    // fetched-options widget is a single text box, never a group.
    if (primary.fetchedOptions) control.optionsAreFetched = true;
    controls.push(control);

    handles.set(controlId, {
      controlId,
      members: group.members.map((member) => ({
        selector: member.selector,
        optionValue: member.optionValue,
        fingerprint: fingerprintOf(member),
      })),
    });
  });

  assertUniqueHandles(handles);
  return { inventory: { vendor, controls }, handles };
}

/**
 * The assertion the ticket is built around. Checked at extraction time,
 * because every later check in the system is blind to it: read-back
 * verifies the WRITE, not the TARGET.
 */
export function assertUniqueHandles(handles: ReadonlyMap<string, ControlHandle>): void {
  const seen = new Map<string, string>();
  for (const [controlId, handle] of handles) {
    if (handle.controlId !== controlId) {
      throw new ControlUniquenessError(`handle ${handle.controlId} is filed under ${controlId}`);
    }
    if (handle.members.length === 0) {
      throw new ControlUniquenessError(`${controlId} has no element to address`);
    }
    for (const member of handle.members) {
      if (!member.selector) {
        throw new ControlUniquenessError(`${controlId} has a member with no selector`);
      }
      const owner = seen.get(member.selector);
      if (owner !== undefined) {
        throw new ControlUniquenessError(
          `${controlId} and ${owner} both resolve to the same element (${member.selector})`,
        );
      }
      seen.set(member.selector, controlId);
    }
  }
}

// --------------------------------------------------------------------------
// The browser half
// --------------------------------------------------------------------------

function fingerprintSpecs(): { vendor: AtsVendor; selectors: readonly string[] }[] {
  return ATS_ADAPTERS.filter(
    (adapter): adapter is AtsAdapter & { vendor: AtsVendor } => adapter.vendor !== null,
  ).map((adapter) => ({ vendor: adapter.vendor, selectors: adapter.fingerprintSelectors }));
}

/**
 * Splits the probe's records into the ones we can address and the ones
 * we cannot. The second list is never silently dropped.
 */
function partitionRecords(result: DomProbeResult): {
  addressable: RawControlRecord[];
  unaddressable: UnaddressableRecord[];
} {
  const addressable: RawControlRecord[] = [];
  const unaddressable: UnaddressableRecord[] = [];
  for (const record of result.records) {
    if (record.selector === null) unaddressable.push(record);
    else addressable.push(record);
  }
  return { addressable, unaddressable };
}

export interface PageProbe {
  matchedVendors: AtsVendor[];
  rootMatched: boolean;
  applyLinkHref: string | null;
  /** Controls that would enter the inventory. `formPresent`'s evidence. */
  fieldCount: number;
}

/**
 * One cheap read, used for layer 1: which vendor does this page claim to
 * be, does it offer an apply link, and does it look like a form at all.
 */
export async function probePage(page: Page, adapter: AtsAdapter): Promise<PageProbe> {
  const result = (await page.evaluate(
    buildEnumerateScript(adapter, fingerprintSpecs(), BOT_CHECK_NAME_TOKENS),
  )) as DomProbeResult;
  const { addressable } = partitionRecords(result);
  return {
    matchedVendors: result.matchedVendors,
    rootMatched: result.rootMatched,
    applyLinkHref: result.applyLinkHref,
    fieldCount: addressable.filter(isFieldRecord).length,
  };
}

/**
 * "Is the apply form on this page?" -- answered from the rendered page,
 * never from the URL. Two answerable controls is the bar: a posting page
 * that is not an application page has none, and one stray newsletter box
 * should not look like an application.
 */
export const MIN_FORM_CONTROLS = 2;

export function formPresent(probe: PageProbe): boolean {
  return probe.fieldCount >= MIN_FORM_CONTROLS;
}

/**
 * The reader. Two page evaluations: enumerate, then resolve one label per
 * GROUP -- the second has to come after grouping because three of the
 * label ladder's rungs are guarded by "this container holds exactly this
 * group and nothing else".
 */
export async function readFieldInventory(
  page: Page,
  adapter: AtsAdapter,
): Promise<ExtractedInventory> {
  const result = (await page.evaluate(
    buildEnumerateScript(adapter, fingerprintSpecs(), BOT_CHECK_NAME_TOKENS),
  )) as DomProbeResult;
  const { addressable, unaddressable } = partitionRecords(result);
  if (unaddressable.length > 0) {
    throw new ControlUniquenessError(
      `the page has ${unaddressable.length} control(s) with no uniquely resolvable path (${unaddressable
        .map((record) => record.tag)
        .join(", ")})`,
    );
  }

  const fields = addressable.filter(isFieldRecord);
  const groups = groupControlRecords(fields);
  const queries: LabelQuery[] = groups.map((group) => ({
    selectors: group.members.map((member) => member.selector),
  }));
  const allSelectors = fields.map((record) => record.selector);
  const labels =
    groups.length === 0
      ? []
      : ((await page.evaluate(buildLabelScript(adapter, queries, allSelectors))) as string[]);

  return buildInventory(groups, labels, adapter.vendor);
}

/**
 * Re-checks that the element a handle's path resolves to is still the one
 * the inventory measured.
 *
 * WHY CARDINALITY IS NOT ENOUGH, and this was a real defect found by this
 * ticket's adversarial review rather than a hypothetical. A `:nth-child`
 * path is positional. If the page inserts a node BETWEEN two
 * identically-shaped field wrappers, every later path still matches
 * exactly one element -- the WRONG one, shifted by one wrapper:
 *
 *     form.prepend(<div class="field"><label>Why…</label><input name="why">)
 *
 *     desired_salary (ctl-1) -> count 1, and it is the `why` box
 *     current_salary (ctl-2) -> count 1, and it is the desired-salary box
 *
 * Both pass a `count === 1` check. The plan then types the user's desired
 * figure into a box the employer reads as something else, and read-back
 * confirms the write -- because read-back checks "what I typed is in the
 * element I typed into", never "that element is the one the plan meant".
 * That is the exact sentence design §3 layer 2 is built around, arriving
 * through the seam built to prevent it.
 *
 * Shifts INSIDE a wrapper (a validation `<p>` appearing before the input)
 * already fail on cardinality. Shifts BETWEEN wrappers do not -- and
 * vendor forms are made of identically-shaped wrappers. It is reachable:
 * Greenhouse and Ashby render conditional custom questions on demand,
 * Ashby re-renders after a resume attach, and child #5 fills in sequence,
 * so the page can change between one `resolveControl` and the next.
 *
 * THE TAG NEEDS NO READ. The path's last segment names it
 * (`… > input:nth-child(3)`), so an element of a different tag cannot
 * match the selector at all and the cardinality check above would already
 * have returned 0. The four attributes below are what a shift can change
 * while the tag stays the same.
 *
 * RESIDUAL, AND CHILD #5 SHOULD WEIGH IT: two controls that match on
 * every field compared below can still swap without being caught. For a
 * radio or checkbox that means all five; for everything else it means
 * four, since `value` is not compared there (see the long note in the
 * function). So two unnamed, id-less text boxes of the same type in one
 * form are indistinguishable to this check -- a real shape, not a
 * theoretical one. Design §3 layer 2's first-named option, "the live
 * `ElementHandle`/`Locator`", closes that completely; a positional path
 * plus a fingerprint is the second option it offers, and this is how far
 * that one goes. It is much narrower than the gap cardinality alone
 * leaves, and it is the kind of control the plan would have had nothing
 * to say about anyway.
 */
async function assertHandleIdentity(
  locator: Locator,
  controlId: string,
  member: ControlHandleMember,
): Promise<void> {
  const expected = member.fingerprint;
  const [rawType, rawId, rawName, rawValue] = await Promise.all([
    locator.getAttribute("type"),
    locator.getAttribute("id"),
    locator.getAttribute("name"),
    locator.getAttribute("value"),
  ]);
  const mismatches: string[] = [];
  // Normalised EXACTLY as dom-probe.ts normalised it, so a match here
  // means the same bytes rather than merely similar ones -- and "exactly"
  // is literal: the page writes `(getAttribute('type') || 'text')`, so
  // this must use `||` too. With `??` an `<input type="">` fingerprints
  // as "text" while this side computes "", and an UNCHANGED page throws.
  // One character, measured by review, not reasoned about.
  const actualType = expected.tag === "input" ? (rawType || "text").toLowerCase() : null;
  const actualId = rawId === null || rawId === "" ? null : rawId;
  if (expected.tag === "input" && actualType !== expected.type) {
    mismatches.push(
      `type ${JSON.stringify(actualType)} (expected ${JSON.stringify(expected.type)})`,
    );
  }
  if (actualId !== expected.domId) {
    mismatches.push(`id ${JSON.stringify(actualId)} (expected ${JSON.stringify(expected.domId)})`);
  }
  if (rawName !== expected.domName) {
    mismatches.push(
      `name ${JSON.stringify(rawName)} (expected ${JSON.stringify(expected.domName)})`,
    );
  }
  // VALUE IS COMPARED ONLY FOR RADIOS AND CHECKBOXES, and this is the one
  // rule here that was got wrong first and fixed by measurement.
  //
  // The first version compared it on every control, on the reasoning that
  // the `value` ATTRIBUTE is the markup's value and only the PROPERTY
  // moves when a user types -- so filling a box would not make it look
  // like a different box. That is true of a static page, which is exactly
  // what the committed fixtures are, so the test written to prove it
  // passed while the production path failed.
  //
  // **React 18 syncs the `value` attribute of a controlled input on every
  // re-render** (`disableInputAttributeSyncing` is off in open-source
  // React), and Greenhouse and Ashby are React. Measured by this ticket's
  // reviewer against this repo's own react-dom@18.3.1: a controlled
  // `<input name="first_name">` fingerprinted with `value: ""`, filled,
  // read back -> attribute "Nicole", and the identity check threw. Child
  // #5's read-back on a controlled text box would therefore have failed
  // CLOSED on every application to those two vendors -- the "a rule that
  // stops a job that is fine" outage, arriving through the opposite door
  // from the one it was written to guard. Textarea, uncontrolled input
  // and `<select>` were unaffected.
  //
  // Narrowing it costs nothing, because `value` only ever separated
  // anything on an option control. There it is genuinely load-bearing and
  // nothing else covers it: prepend an option to a radio group and the
  // "Yes" handle lands on "No" with the same `name`, no `id` and the same
  // `type`. On a text-like control the attribute distinguishes nothing
  // real -- two text boxes are told apart by `name`, `id` and `type`.
  const comparesValue = expected.type === "radio" || expected.type === "checkbox";
  if (comparesValue && rawValue !== expected.optionValue) {
    mismatches.push(
      `value ${JSON.stringify(rawValue)} (expected ${JSON.stringify(expected.optionValue)})`,
    );
  }
  if (mismatches.length > 0) {
    throw new ControlUniquenessError(
      `control ${controlId} resolves to a DIFFERENT element than the one it was read from -- ${mismatches.join(
        ", ",
      )} (${member.selector}). The page changed between reading the form and using it.`,
    );
  }
}

/**
 * Address a control by its handle, re-verifying BOTH cardinality and
 * identity at use time. This is the entry point child #5 fills through:
 * every later step addresses a control by `controlId`, never by the
 * page's own id.
 */
export async function resolveControl(
  page: Page,
  handles: ReadonlyMap<string, ControlHandle>,
  controlId: string,
  optionValue?: string,
): Promise<Locator> {
  const handle = handles.get(controlId);
  if (!handle) throw new ControlUniquenessError(`no handle for control ${controlId}`);
  // MATCHED ON THE PUBLISHED KEY, NOT ON THE RAW ATTRIBUTE (ticket
  // 9e2933a). The caller is handing back a string it read out of
  // `control.options[].value`, which had the fallback applied; matching it
  // against the raw attribute meant an unvalued option could never be
  // found at all.
  const matches =
    optionValue === undefined
      ? handle.members.slice(0, 1)
      : handle.members.filter((candidate) => optionKeyOf(candidate) === optionValue);
  if (matches.length === 0) {
    throw new ControlUniquenessError(
      `control ${controlId} has no option ${JSON.stringify(optionValue)}`,
    );
  }
  // AND THE MATCH MUST BE UNIQUE -- the other half of 9e2933a, and the
  // half that is a REFUSAL rather than a fix.
  //
  // Applying the fallback on both sides is not sufficient on its own,
  // because the fallback is not injective: a group whose options all lack
  // a `value` publishes the SAME key for every one of them. Ashby's
  // pronoun question is exactly that -- five options, all published as
  // "on" -- so a `.find` would have handed back the FIRST member for all
  // five and ApplyBot would have ticked "He/Him" for a user whose stored
  // answer is "She/Her", with read-back resolving the same wrong element
  // and confirming it. A loud stop is the only safe answer to a question
  // about the user's own identity; see fields/plan.ts's
  // `voluntaryDisclosureFill`, which refuses a NEAR match for the same
  // reason this refuses an AMBIGUOUS one.
  //
  // This also closes a shape neither path guarded: two options carrying
  // the same REAL `value`, which is legal markup and silently resolved to
  // the first one.
  //
  // WHAT THIS COSTS, SAID PLAINLY, because child #8 (98c9697) has to plan
  // against it and a refusal is easy to read as a fix. Counted on the
  // committed capture: `ashby.html` has 19 radios in 4 groups (pronouns 5,
  // EEOC gender 3, race 8, veteran status 3) and NOT ONE carries a
  // `value=`. So after this ticket **no Ashby radio group is fillable**,
  // the yes/no eligibility questions included. Net movement on that
  // capture is ZERO controls from unfillable to fillable: the one group
  // the extractor reaches moves from a FALSE reason ("has no option") to
  // the TRUE one. That is the right trade -- the alternative was ticking
  // the first option and calling it filled -- but it is a stop, not a
  // capability.
  //
  // The cure is a distinguishing key per option, which the inventory could
  // publish: `options[]` and `handle.members[]` are built from the same
  // list in the same order, and the labels ARE distinct on this capture.
  // Deliberately not done here -- a label-keyed lookup would be a THIRD
  // parallel addressing fact on top of the two arrays `aa377f3` exists to
  // collapse.
  if (matches.length > 1) {
    const unvalued = matches.every((candidate) => candidate.optionValue === null)
      ? ` (none of them has a \`value\` attribute, so the page submits HTML's default for all ${matches.length})`
      : "";
    throw new ControlUniquenessError(
      `control ${controlId} offers ${matches.length} options that all carry the value ${JSON.stringify(
        optionValue,
      )}${unvalued}, so ApplyBot cannot tell which one the answer meant and will not guess.`,
    );
  }
  const member = matches[0];
  const locator = page.locator(member.selector);
  const count = await locator.count();
  // The path was unique when it was built. If it is not unique now, the
  // page has changed underneath the plan and the plan's targets can no
  // longer be trusted -- which is a stop, not a best guess.
  if (count !== 1) {
    throw new ControlUniquenessError(
      `control ${controlId} now resolves to ${count} elements (${member.selector})`,
    );
  }
  // One element is not the same claim as the RIGHT element. See above.
  await assertHandleIdentity(locator, controlId, member);
  return locator;
}
