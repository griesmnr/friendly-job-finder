import type { ApplicationStatus } from "@friendly-job-finder/shared";

import { STATUS_DOT_CLASS } from "./statusVisuals";

interface StatusFunnelProps {
  counts: Record<ApplicationStatus, number>;
  meta: Record<ApplicationStatus, { label: string }>;
}

/**
 * The actual "funnel" Nicole meant (distinct from the StatusSummary
 * square grid she also asked for separately and liked -- deleted, ticket
 * a005e8a -- which wasn't this): one horizontal bar per in-progress
 * status, stacked vertically,
 * each bar's width proportional to its count relative to the LARGEST
 * count among them -- not to the total -- so the biggest bar always
 * fills the full available width and every other bar's size directly
 * shows how it compares. Confirmed against Claude Duet's own screenshot
 * by pixel-measuring bar widths: needs_action (63) filled the full
 * available width, applied (48) measured 284px against needs_action's
 * 372px (284/372 = 0.763, matching 48/63 = 0.762 almost exactly), and
 * heard_back (1) rendered as a 6px sliver (1/63 of that same width) --
 * confirming "normalize to max", not "normalize to sum".
 *
 * Bars are CENTER-aligned, not left-aligned -- measured centers for all
 * three bars landed on the same x-coordinate pixel-for-pixel. That
 * symmetric shrinking from a shared center is what actually produces a
 * funnel silhouette; left-aligned bars of decreasing width would just
 * look like a bar chart.
 *
 * Returns null when fewer than two funnel statuses have a non-zero count.
 * With exactly one visible status, that status IS the largest, so its bar
 * always fills the entire width regardless of the number behind it. One
 * application or forty, the graphic is identical and carries zero
 * information -- it also isn't a funnel, just a filled rectangle.
 *
 * THE JUSTIFICATION FOR THAT GAP IS NOW GONE, FLAGGED HERE RATHER THAN
 * SILENTLY FIXED (ticket a005e8a's own review, 2026-12-18): this used to
 * read "the sibling StatusSummary square grid still renders at one
 * status, which is useful for a new user" -- i.e. the one-status case
 * was covered elsewhere, so returning null here cost nothing. That
 * sibling is deleted. A user with exactly one funnel-eligible status
 * (the common case for a brand-new account: one backlog application)
 * now sees NO status graphic anywhere on the dashboard -- StatusFunnel
 * null, nothing filling the gap. Whether that's still the right call is
 * Nicole's, not this diff's: left as-is, not changed, because this
 * ticket's instruction was explicitly "StatusFunnel STAYS... ask before
 * touching it" for behavior, which a one-status threshold change would
 * be. This comment is the asking.
 *
 * FUNNEL_STATUSES excludes rejected/closed on purpose: per Nicole, "the
 * funnel is meant to show activity", and those two are dead ends, not
 * activity. offer stays in, even though Claude Duet's own funnel has no
 * equivalent category for it -- an offer in hand is very much still
 * activity, arguably the funnel's own end goal, so it's included rather
 * than following Claude Duet's exact category list. StatusFilterPills
 * already shows every status's real count elsewhere on this page,
 * rejected/closed included (the StatusSummary square grid used to as
 * well, until it was deleted -- ticket a005e8a).
 *
 * "not_interested" (ticket f1c6cc0) is excluded the same way, for the same
 * reason -- it's deliberately NOT added to this list below. Since this is
 * an explicit whitelist rather than "every status minus a blocklist",
 * that exclusion needs no code change here, only this note recording that
 * it's intentional, not an oversight: a user declining a backlog item
 * before ever applying is exactly the kind of dead end rejected/closed
 * already don't count as activity.
 */
const FUNNEL_STATUSES: readonly ApplicationStatus[] = [
  "backlog",
  "needs_action",
  "applied",
  "heard_back",
  "interviewing",
  "offer",
];

export function StatusFunnel({ counts, meta }: StatusFunnelProps) {
  const visibleStatuses = FUNNEL_STATUSES.filter((status) => counts[status] > 0);
  if (visibleStatuses.length < 2) {
    return null;
  }

  const maxCount = Math.max(...visibleStatuses.map((status) => counts[status]));

  return (
    <div
      data-testid="status-funnel"
      className="flex w-full max-w-xs flex-col items-center gap-2"
      role="img"
      aria-label={visibleStatuses
        .map((status) => `${meta[status].label}: ${counts[status]}`)
        .join(", ")}
    >
      {visibleStatuses.map((status) => {
        const count = counts[status];
        const widthPercent = (count / maxCount) * 100;
        return (
          <div
            key={status}
            data-testid={`status-funnel-bar-${status}`}
            data-count={count}
            title={`${meta[status].label}: ${count}`}
            className={`h-3 min-w-[4px] rounded-full ${STATUS_DOT_CLASS[status]}`}
            style={{ width: `${widthPercent}%` }}
          />
        );
      })}
    </div>
  );
}
