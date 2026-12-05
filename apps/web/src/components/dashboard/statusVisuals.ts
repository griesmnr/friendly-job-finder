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
};

/**
 * Tailwind arbitrary-value class per status, for the dashboard's
 * status-summary bar -- a solid, full-opacity fill with no text on top of
 * it, so it can use STATUS_COLOR_HEX directly with no contrast
 * adjustment needed.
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
export const STATUS_BAR_COLOR: Record<ApplicationStatus, string> = {
  backlog: "bg-[#caa569]",
  needs_action: "bg-[#de7258]",
  applied: "bg-[#ede9e4]",
  heard_back: "bg-[#7dcd9a]",
  interviewing: "bg-[#47c675]",
  offer: "bg-[#2cae5b]",
  rejected: "bg-[#6a655e]",
  closed: "bg-[#2d2a27]",
};

/**
 * Same values as STATUS_BAR_COLOR, as a small decorative square (Badge's
 * leading dot) instead of a bar segment -- separate literal map for the
 * same Tailwind-JIT-can't-see-dynamic-classes reason given above, kept in
 * sync with STATUS_COLOR_HEX by eye since both are three lines apart in
 * the same file.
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
};
