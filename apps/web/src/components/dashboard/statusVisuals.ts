import type { ApplicationStatus } from "@friendly-job-finder/shared";

/**
 * The single source of truth for every status's color, as a literal hex
 * value -- not a named Tailwind color family. Re-done on 2026-12-04 after
 * two earlier passes (first re-huing only backlog/heard_back/interviewing,
 * then all eight to named Tailwind colors "in the spirit of" Claude Duet's
 * palette) both still read as visibly different from Claude Duet to
 * Nicole. Named-color approximation was the actual problem, not the hue
 * choices -- so this pass pixel-samples the real screenshots (clean areas,
 * not text/icon edges) and uses those hex values directly via Tailwind's
 * arbitrary-value syntax (`bg-[#rrggbb]`), guaranteeing an exact match
 * instead of a "closest named shade."
 *
 * Six of eight are direct, unaltered samples from Claude Duet's own status
 * legend (see apps/web/src/components/ui/badge.tsx for where each was
 * sampled from):
 *
 *   needs_action  #de7258  (coral)
 *   applied       #ede9e4  (near-white)
 *   heard_back    #7dcd9a  (sage green)
 *   rejected      #6a655e  (muted taupe-gray)
 *   backlog       #caa569  (gold/tan)
 *   closed        #2d2a27  (near-black -- intentionally almost invisible
 *                          against the page, matching Claude Duet's own
 *                          de-emphasized treatment of closed items)
 *
 * interviewing/offer have no Claude Duet equivalent to sample: its legend
 * merges them with heard_back into one "Heard back / interviewing" bucket
 * with a single color, and has no "offer" category at all. This app keeps
 * them as distinct statuses, so each gets a deeper/more saturated shade in
 * the SAME hue family as heard_back (hue ~142, Claude Duet's green)
 * rather than an unrelated hue -- the only two values in this file that
 * are picked, not sampled, and documented here for exactly that reason.
 *
 *   heard_back    #7dcd9a  (sampled)
 *   interviewing  #47c675  (same hue, +8% saturation, -12% lightness)
 *   offer         #2cae5b  (same hue, +15% saturation, -22% lightness)
 *
 * "not_interested" (ticket f1c6cc0) has no Claude Duet equivalent either --
 * that legend predates this status entirely. Picked, not sampled: a cool
 * slate-blue, #7d8694, distinct from every other hue in this file (the
 * warm gold/coral/taupe/near-black palette above) so it reads as its own
 * "set aside" category rather than a shade of "rejected" or "closed" --
 * the two closest in MEANING, which makes them the two most important to
 * stay visually distinct from.
 */
export const STATUS_COLOR_HEX: Record<ApplicationStatus, string> = {
  backlog: "#caa569",
  needs_action: "#de7258",
  applied: "#ede9e4",
  heard_back: "#7dcd9a",
  interviewing: "#47c675",
  offer: "#2cae5b",
  rejected: "#6a655e",
  closed: "#2d2a27",
  not_interested: "#7d8694",
};

/**
 * Tailwind arbitrary-value class per status -- used for Badge's leading
 * dot (badge.tsx), a small solid-color decorative fill with no text on
 * top of it, so it can use STATUS_COLOR_HEX directly with no contrast
 * adjustment needed.
 *
 * Also used by the now-deleted StatusSummary square grid (ticket a005e8a)
 * and StatusFunnel's proportional bars (ticket 10e2693) until each was
 * removed in turn -- this stayed both times, unlike either component,
 * because it's still needed by Badge.
 *
 * Written out as literal `bg-[#rrggbb]` strings, not derived from
 * STATUS_COLOR_HEX via template-string interpolation: Tailwind's JIT
 * scanner finds utility classes by searching source files for literal
 * substrings, not by executing JS, so a dynamically-built class name
 * (`` `bg-[${hex}]` ``) never appears verbatim in this file's text and
 * silently generates no CSS at all. Each value below is still copied
 * directly from STATUS_COLOR_HEX, just as a literal rather than a
 * reference, so the two can't drift without being obviously inconsistent
 * side by side.
 */
export const STATUS_DOT_CLASS: Record<ApplicationStatus, string> = {
  backlog: "bg-[#caa569]",
  needs_action: "bg-[#de7258]",
  applied: "bg-[#ede9e4]",
  heard_back: "bg-[#7dcd9a]",
  interviewing: "bg-[#47c675]",
  offer: "bg-[#2cae5b]",
  rejected: "bg-[#6a655e]",
  closed: "bg-[#2d2a27]",
  not_interested: "bg-[#7d8694]",
};

/**
 * Tailwind arbitrary-value classes per status -- used for ApplicationRow's
 * (DashboardPage.tsx) per-row left-border accent + faint background tint.
 * Ticket ce4e2a0 generalizes what was previously backlog-only styling (a
 * solid #caa569 left border plus a 5%-opacity tint of that same color) to
 * every status, each rendered in its own STATUS_COLOR_HEX value.
 *
 * Written out as literal `border-l-[#rrggbb] bg-[#rrggbb]/5` strings per
 * status, NOT built via template-string interpolation off STATUS_COLOR_HEX
 * -- same reasoning as STATUS_DOT_CLASS directly above: Tailwind's JIT
 * scanner finds utility classes by searching source files for literal
 * substrings, not by executing JS, so a dynamically-built class name (e.g.
 * `` `border-l-[${hex}]` ``) never appears verbatim in this file's text and
 * silently generates no CSS at all -- no error, just a missing style. Each
 * value below is still copied directly from STATUS_COLOR_HEX, just as a
 * literal rather than a reference, so the two can't drift without being
 * obviously inconsistent side by side.
 *
 * Visual judgment call on the two deliberately-extreme colors in this
 * palette (ticket ce4e2a0), corrected during review after the first
 * implementation pass reasoned about this backwards. The first pass
 * assumed the dashboard renders on a light page background when judging
 * which borders would look too prominent or too faint; it doesn't --
 * index.html hardcodes `class="dark"` (see src/lib/theme.ts) and every row
 * sits on `--background`'s real value, #171513 (near-black). Contrast
 * against THAT background, not an assumed light one, is what actually
 * matters:
 *   - closed (#2d2a27, near-black): contrast ratio against #171513 is
 *     ~1.28:1 -- genuinely near-invisible, exactly matching this color's
 *     documented original intent in STATUS_COLOR_HEX above ("intentionally
 *     almost invisible against the page"). Not a problem, despite the
 *     first pass flagging it as the likely-most-prominent border of the
 *     nine -- that judgment assumed a light background and doesn't hold.
 *   - applied (#ede9e4, near-white): contrast ratio against #171513 is
 *     ~15.07:1 -- the HIGHEST of all nine statuses, making its full-opacity
 *     border the single most eye-catching accent on the whole dashboard.
 *     That's backwards from the design goal: backlog is meant to carry the
 *     most attention ("stuck waiting on Nicole specifically"), and applied
 *     is also likely the single most common status in practice, so an
 *     applied-dominated dashboard would end up covered in bright white
 *     bars. Nicole was asked directly and approved toning it down (see
 *     STATUS_ROW_ACCENT_CLASS's `applied` entry below, which uses a
 *     dimmed `/60` border opacity instead of full opacity -- effective
 *     contrast against #171513 drops to ~6.03:1, still below backlog's
 *     ~7.89:1 (so applied doesn't outrank backlog for attention) and
 *     comfortably above fully-invisible (1:1), i.e. calm rather than
 *     either loud or indistinguishable from "no status". `/60` was chosen
 *     specifically over `/40`: at `/40` the blended border color
 *     (#6d6a67) collided perceptually with "rejected"'s border color
 *     (#6a655e, ΔE ≈ 3.2), too close to tell apart on a thin 4px border.
 *     `/60` (blended #979490) stays well separated from rejected (ΔE ≈ 18.6)
 *     and not_interested (ΔE ≈ 12.6).)
 *     The background tint stays at the shared `/5` -- already subtle
 *     enough pre- and post-tonedown that it doesn't need its own change.
 */
export const STATUS_ROW_ACCENT_CLASS: Record<ApplicationStatus, string> = {
  backlog: "border-l-[#caa569] bg-[#caa569]/5",
  needs_action: "border-l-[#de7258] bg-[#de7258]/5",
  // applied is the one deliberate exception to "border opacity always
  // matches STATUS_COLOR_HEX at full strength" -- see the comment block
  // above. Still a literal string (no interpolation), still has its own
  // `/5` background tint identical in form to every other status; only the
  // border's own opacity suffix (`/60` instead of implicit full opacity)
  // differs, specifically to detune what would otherwise be the single
  // brightest border on the dashboard.
  applied: "border-l-[#ede9e4]/60 bg-[#ede9e4]/5",
  heard_back: "border-l-[#7dcd9a] bg-[#7dcd9a]/5",
  interviewing: "border-l-[#47c675] bg-[#47c675]/5",
  offer: "border-l-[#2cae5b] bg-[#2cae5b]/5",
  rejected: "border-l-[#6a655e] bg-[#6a655e]/5",
  closed: "border-l-[#2d2a27] bg-[#2d2a27]/5",
  not_interested: "border-l-[#7d8694] bg-[#7d8694]/5",
};
