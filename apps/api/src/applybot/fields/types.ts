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
