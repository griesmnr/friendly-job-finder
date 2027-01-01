import type { ApplyBotPolarity, ApplyBotPreferenceKey } from "@friendly-job-finder/shared";

/**
 * The field inventory: a flat, text-only list of the controls a rendered
 * apply form shows (design docs/applybot-form-filling.md §3, layer 2).
 *
 * THIS TICKET (1a7b0e8) DEFINES THE TYPE AND CONSUMES IT; IT DOES NOT READ
 * IT FROM A PAGE. Child #4 adds `inventory.ts` next to this file -- the
 * per-ATS reader that produces one of these from a live DOM, with the
 * adapter rules and the `controlId` uniqueness assertion. Everything in
 * this directory today is pure: inventory in, plan out, no browser.
 *
 * Measured size of a real form's inventory is ~500-650 tokens, against
 * 21k-184k for the raw page (design §3), which is why layer 4 is sent this
 * and never HTML.
 */
export interface FieldInventory {
  /** The ATS this came from, when an adapter recognised one. Data only. */
  vendor?: string | null;
  controls: InventoryControl[];
}

/**
 * How the control takes an answer. Deliberately coarser than the DOM:
 * `radio_group`/`select`/`combobox` differ in how they are OPERATED (child
 * #5's problem), not in how they are ANSWERED.
 *
 * `bot_check` is the hidden challenge-response field every measured ATS
 * ships (design §6.3). It is in the inventory so the plan can refuse it
 * explicitly rather than treat it as an anonymous text box.
 */
export type ControlKind =
  | "text"
  | "textarea"
  | "email"
  | "tel"
  | "url"
  | "number"
  | "date"
  | "checkbox"
  | "radio_group"
  | "select"
  | "combobox"
  | "multi_select"
  | "file"
  | "password"
  | "bot_check";

export interface InventoryOption {
  /** What the control carries for this choice. */
  value: string;
  /** What the user reads for this choice. */
  label: string;
}

export interface InventoryControl {
  /**
   * The EXTRACTOR'S OWN handle, never the page's `id` (design §3, layer
   * 2): duplicate `id`s are common on embedded boards, and read-back
   * verification checks the write, not the target.
   */
  controlId: string;
  kind: ControlKind;
  /**
   * `required`, `aria-required="true"`, a trailing `*` in the label, or a
   * vendor rule -- machine-readable on all three measured forms (§6.1).
   */
  required: boolean;
  /**
   * The rendered, innerText-style label text: what the human actually
   * sees, with `display:none` / `visibility:hidden` / zero-size /
   * `aria-hidden` subtrees excluded. BOTH identification layers read this
   * and only this (design §3.1 rule 1).
   */
  visibleLabel: string;
  /**
   * The `aria-label` / `aria-labelledby` value, extracted as a
   * CROSS-CHECK AND NEVER AS A SOURCE. Where it materially differs from
   * `visibleLabel`, that is a disagreement and the control is asked --
   * the one case the agreement rule cannot otherwise see, because a label
   * carrying hidden text flips both readers at once while the human reads
   * the direct question. Null when the control has none.
   */
  accessibleName?: string | null;
  /** The control's own options, for anything that offers a choice. */
  options?: InventoryOption[];
  /**
   * This control's options DO NOT EXIST IN THE PAGE until the widget has
   * been typed into and has fetched them (ticket `20576dc`). Declared by
   * the vendor adapter, never guessed -- see `fetchedOptionControls` in
   * ../ats/types.ts.
   *
   * TWO CONSEQUENCES, and they are the whole point of carrying this as a
   * separate flag rather than folding it into `kind`:
   *
   *  1. PLANNING. The control is classified `combobox`, so it is not a
   *     free-text control and a stored string can never simply be typed
   *     into it -- `freeTextOnlyFill` asks instead, which is §4.1's
   *     existing rule for a typeahead ("Ask for a typeahead/enum that
   *     requires picking one of a fixed list that may not contain the
   *     user's answer"), now reaching a widget that never announced
   *     itself as one.
   *  2. FILLING. `.fill()` is not merely ineffective on such a widget, it
   *     is harmful: on the measured one it opens the flyout and the
   *     following blur then wipes the field. So `submission/fill.ts`
   *     routes these to a type-and-choose path instead, and every OTHER
   *     combobox keeps the `.fill()` it has today.
   */
  optionsAreFetched?: boolean;
  /** `maxlength`, used by §6.7's free-text-essay detection. */
  maxLength?: number | null;
  /** A file input's `accept`, checked against the resume before upload (§6.6). */
  accept?: string | null;
  /** True when the form shipped this checkbox already ticked (§4.1's opt-in row). */
  preChecked?: boolean;
  /**
   * The page's own `id`/`name`/`autocomplete`, carried AS DATA, NOT AS
   * IDENTITY (design §3, layer 2). The structural layer may read them as
   * one signal among others; nothing addresses a control by them.
   */
  domId?: string | null;
  domName?: string | null;
  autocomplete?: string | null;
}

/** The pay range parsed from THIS posting, or null when none was (design §4.4). */
export interface PostedSalaryRange {
  minUsd: number;
  maxUsd: number;
}

/**
 * One layer-3 claim: a preference key, and for a boolean control the
 * polarity. Layer 3 is an ALLOWLIST -- a control it does not claim stays
 * unclaimed (design §6.2), and `null` is the normal answer.
 */
export interface StructuralClaim {
  controlId: string;
  preferenceKey: ApplyBotPreferenceKey;
  polarity: ApplyBotPolarity;
}

/**
 * ONE ANSWER THE USER HAS ALREADY TYPED FOR THIS JOB (ticket 551ddf0), as
 * the plan is allowed to read it back.
 *
 * Projected from an `applybot_job_questions` row by the IO half
 * (submission/index.ts's `loadPriorAnswers`), deliberately down to two
 * fields. What is dropped and why:
 *
 * - the row's `id`, `ordinal`, `askedAt`, `answeredAt`: ORDER is the only
 *   thing the plan needs from them and order is carried by the array
 *   itself, oldest first. Nothing here is written back, so the row's
 *   identity is not needed to consume it -- see `buildFillPlan`'s
 *   consumption note for why that is the semantics and not an omission.
 * - the row's `controlKind` and `options`: the question is re-matched
 *   against the control AS IT IS NOW, never against the shape it had when
 *   it was asked. A stored `choice` whose control is now a text box, or a
 *   stored option list the form no longer offers, must not be able to
 *   argue for a fill; only the live control may. Carrying the old shape
 *   here would invite exactly that comparison.
 * - the row's `kind` (`field`/`structural`/`attestation`): a structural or
 *   attestation row is not a candidate at all and the IO half does not
 *   project one. The planner's own never-answer guard is the second,
 *   independent check -- an attestation control refuses on its own label,
 *   on every plan, whatever rows arrive here.
 *
 * NOTHING IN THIS TYPE MAY BE LOGGED. `answer` is the user's own words --
 * an essay, an address, a salary -- and `questionText` is the employer's
 * verbatim wording.
 */
export interface PriorQuestionAnswer {
  /**
   * The question text as it was ASKED -- `applybot_job_questions
   * .question_text`, which the planner wrote from a control's visible
   * label. The join key, and the only handle an employer-authored field
   * has; see `buildFillPlan`'s matching note.
   */
  questionText: string;
  /**
   * Whatever the user gave, exactly as stored (design §4.3): never
   * normalised, never validated against a vocabulary this layer invents,
   * and therefore `unknown` rather than a string.
   */
  answer: unknown;
}

/**
 * ONE ANSWER THE USER ASKED TO BE SAVED FOR FUTURE APPLICATIONS (ticket
 * 6aff263), as the plan is allowed to read it back on a LATER application.
 *
 * STRUCTURALLY IDENTICAL TO `PriorQuestionAnswer` AND DELIBERATELY A
 * SEPARATE TYPE. The two carry the same two fields and mean different
 * things, and the difference is the whole of ticket 6aff263:
 *
 * - a `PriorQuestionAnswer` is scoped to ONE JOB. The user typed it into
 *   this posting's own pause card and no consent is involved in repeating
 *   it back to the form it was typed for (`551ddf0`).
 * - a `SavedQuestionAnswer` has crossed an application boundary. It exists
 *   only because the user ticked "save this answer for future
 *   applications", and that tick is the consent record authorising it to
 *   reach a DIFFERENT employer's form.
 *
 * One type used for both would make the two indistinguishable at every
 * call site that matters -- and the one that matters most is the read: a
 * function handed "the answers" cannot tell whether it may use them on a
 * stranger's form. Two types means a caller that mixes them up does not
 * compile.
 *
 * NOTHING IN THIS TYPE MAY BE LOGGED, for the same reason as
 * `PriorQuestionAnswer`: `answer` is the user's own words and
 * `questionText` is an employer's verbatim wording.
 */
export interface SavedQuestionAnswer {
  /**
   * The question text this answer was saved AGAINST -- the label of the
   * control the user answered on the earlier application, trimmed. The
   * join key, matched by exact equality against the current form's visible
   * label; see `buildFillPlan`'s `savedAnswersByLabel`.
   */
  questionText: string;
  /** Whatever the user gave, exactly as stored, and therefore `unknown`. */
  answer: unknown;
}
