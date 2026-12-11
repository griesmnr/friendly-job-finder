import { APPLICATION_STATUSES, type ApplicationStatus } from "@friendly-job-finder/shared";

import { Badge, type BadgeProps } from "@/components/ui/badge";
import { cn } from "@/lib/utils";

export type StatusFilterValue = ApplicationStatus | "all";

interface StatusFilterPillsProps {
  meta: Record<ApplicationStatus, { label: string; variant: BadgeProps["variant"] }>;
  counts: Record<ApplicationStatus, number>;
  active: StatusFilterValue;
  onChange: (value: StatusFilterValue) => void;
}

/**
 * One color-matched pill per status (reusing the exact Badge variant each
 * status already renders elsewhere on this page, so the filter pills and
 * the inline status badges never drift out of sync), plus a leading "All"
 * pill that is the only way back to the unfiltered list once a status
 * pill has been clicked. The All pill shows a total count in parentheses,
 * matching the status pills' shape.
 *
 * Each pill is a real <button> wrapping a Badge purely for its color
 * styling -- the button carries the click handling and `aria-pressed`,
 * the Badge carries the look.
 */
export function StatusFilterPills({ meta, counts, active, onChange }: StatusFilterPillsProps) {
  const totalCount = APPLICATION_STATUSES.reduce((sum, status) => sum + counts[status], 0);

  return (
    <div data-testid="status-filter-pills" className="flex flex-wrap items-center gap-2">
      <button
        type="button"
        data-testid="status-filter-all"
        aria-pressed={active === "all"}
        onClick={() => onChange("all")}
        className={cn(
          "inline-flex items-center rounded-full px-2.5 py-0.5 text-xs font-semibold whitespace-nowrap transition",
          active === "all"
            ? "bg-foreground text-background"
            : "bg-secondary text-secondary-foreground hover:bg-secondary/80",
        )}
      >
        All ({totalCount})
      </button>
      {APPLICATION_STATUSES.map((status) => {
        const isActive = active === status;
        return (
          <button
            key={status}
            type="button"
            data-testid={`status-filter-${status}`}
            aria-pressed={isActive}
            onClick={() => onChange(status)}
            className="rounded-full focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
          >
            <Badge
              variant={meta[status].variant}
              className={cn(
                "cursor-pointer select-none",
                isActive
                  ? "ring-2 ring-offset-1 ring-offset-background ring-foreground"
                  : "opacity-60 hover:opacity-100",
              )}
            >
              {meta[status].label} ({counts[status]})
            </Badge>
          </button>
        );
      })}
    </div>
  );
}
