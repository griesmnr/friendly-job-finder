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
 * dot (badge.tsx) and the dashboard's "funnel" square grid
 * (StatusSummary.tsx), both small solid-color decorative fills with no
 * text on top of them, so they can use STATUS_COLOR_HEX directly with no
 * contrast adjustment needed.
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
 * palette (ticket ce4e2a0), recorded here rather than silently assumed:
 *   - applied (#ede9e4, near-white): at 5% opacity the tint is essentially
 *     imperceptible and the border itself reads very faint against the
 *     page background. Judged ACCEPTABLE, not a bug -- "applied" was
 *     already deliberately given the least-emphasized color in this
 *     palette (see STATUS_COLOR_HEX's own comment), so an accent that's
 *     nearly invisible is consistent with that intent.
 *   - closed (#2d2a27, near-black): unlike the small-dot context (where
 *     near-black was chosen specifically so closed reads as
 *     "intentionally almost invisible"), a solid near-black 4px-wide left
 *     border spanning the full row height is considerably more visually
 *     prominent than a small dot ever was -- arguably the MOST
 *     eye-catching border of all nine statuses, which is the opposite of
 *     "closed" items' intended de-emphasis. Implemented per this ticket's
 *     explicit instruction to apply the identical formula to every status
 *     uniformly (and to leave STATUS_COLOR_HEX itself unchanged), but
 *     flagged here as a likely follow-up candidate -- e.g. a lower
 *     border opacity specifically for closed -- rather than silently
 *     assumed fine.
 */
export const STATUS_ROW_ACCENT_CLASS: Record<ApplicationStatus, string> = {
  backlog: "border-l-[#caa569] bg-[#caa569]/5",
  needs_action: "border-l-[#de7258] bg-[#de7258]/5",
  applied: "border-l-[#ede9e4] bg-[#ede9e4]/5",
  heard_back: "border-l-[#7dcd9a] bg-[#7dcd9a]/5",
  interviewing: "border-l-[#47c675] bg-[#47c675]/5",
  offer: "border-l-[#2cae5b] bg-[#2cae5b]/5",
  rejected: "border-l-[#6a655e] bg-[#6a655e]/5",
  closed: "border-l-[#2d2a27] bg-[#2d2a27]/5",
  not_interested: "border-l-[#7d8694] bg-[#7d8694]/5",
};
