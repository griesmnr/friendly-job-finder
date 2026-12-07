import {
  APPLICATION_STATUSES,
  type ApplicationResponse,
  type ApplicationStatus,
  type ApplicationStatusEventResponse,
  type ApplicationsPagination,
} from "@friendly-job-finder/shared";
import { motion } from "framer-motion";
import { useEffect, useMemo, useState } from "react";

import {
  StatusFilterPills,
  type StatusFilterValue,
} from "@/components/dashboard/StatusFilterPills";
import { StatusFunnel } from "@/components/dashboard/StatusFunnel";
import { StatusSummary } from "@/components/dashboard/StatusSummary";
import { STATUS_ROW_ACCENT_CLASS } from "@/components/dashboard/statusVisuals";
import { Badge, type BadgeProps } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardTitle } from "@/components/ui/card";
import { getSession, listApplications, markNotInterested } from "@/lib/api";
import { deriveDisplayName } from "@/lib/displayName";
import { getTimeOfDayGreeting } from "@/lib/greeting";
import { Link, navigate } from "@/lib/router";
import { cn } from "@/lib/utils";

type LoadState = "loading" | "redirecting" | "error" | "loaded";

// Every key here is required at the TYPE level (Record<ApplicationStatus, ...>)
// -- adding a 9th status (ApplicationStatus) that apps/api can now return
// without adding its entry here would fail to compile, not silently render
// wrong. That's exactly the guardrail that caught this ticket's own
// "not_interested" addition needing an entry here (StatusFilterPills
// indexes this map unconditionally for every APPLICATION_STATUSES value --
// a missing key would throw at render, not just look wrong).
const STATUS_META: Record<ApplicationStatus, { label: string; variant: BadgeProps["variant"] }> = {
  backlog: { label: "Backlog", variant: "backlog" },
  needs_action: { label: "Needs action", variant: "needs_action" },
  applied: { label: "Applied", variant: "applied" },
  heard_back: { label: "Heard back", variant: "heard_back" },
  interviewing: { label: "Interviewing", variant: "interviewing" },
  offer: { label: "Offer", variant: "offer" },
  rejected: { label: "Rejected", variant: "rejected" },
  closed: { label: "Closed", variant: "closed" },
  not_interested: { label: "Not interested", variant: "not_interested" },
};

/** Statuses the "Not interested" button is offered for -- mirrors apps/api's DISMISSIBLE_STATUSES (src/db/queries.ts). */
const DISMISSIBLE_STATUSES: readonly ApplicationStatus[] = ["backlog", "needs_action"];

/**
 * The signed-in dashboard: every application GET /applications reports,
 * each with its current status.
 *
 * Auth/onboarding gate: there is no separate "am I allowed here" check
 * before this. The page's entire gate is still GET /applications alone --
 * apps/api/src/applications/routes.ts runs requireSession THEN
 * requireResume (ticket 95e99a7) on that exact route, so its response code
 * tells this page everything it needs: 401 means "not signed in" (missing,
 * malformed, unknown or expired session -- see
 * apps/api/src/auth/session.ts), 403 means "signed in, but no resume
 * linked yet" (apps/api/src/resumes/routes.ts's requireResume). Both send
 * the visitor back to "/" -- that's deliberate, not an approximation: "/"
 * is where BOTH halves of onboarding (resume upload, Google sign-in) live,
 * so there is nowhere more specific to send either case. Nothing else
 * redirects.
 *
 * GET /auth/session is also fetched now, to read the signed-in user's email
 * for the greeting below, but deliberately in a SEPARATE effect rather
 * than alongside /applications in one Promise.all. Those are not the same
 * thing: Promise.all would keep its gating logic correct (still only
 * /applications' 401 redirects) but would still make /applications'
 * already-successful result wait on /auth/session before anything renders
 * -- a slow or hanging /auth/session would hold the whole page on
 * "Loading..." for no reason. Two independent effects mean /applications
 * drives `state` (loading/redirecting/error/loaded) entirely on its own
 * timing, and /auth/session only ever touches `displayName`, whenever it
 * happens to resolve -- even after the page has already rendered, even if
 * it never resolves at all (same as the nameless greeting).
 *
 * The Gmail connection status/disconnect control (ticket 3f76583) used to
 * live here too, but moved to its own page -- see SettingsPage.tsx, reached
 * via the "Settings" link below -- per ticket 3e9fd91: Nicole didn't want
 * that control so visible on the dashboard.
 */
export default function DashboardPage() {
  const [state, setState] = useState<LoadState>("loading");
  const [applications, setApplications] = useState<ApplicationResponse[]>([]);
  const [pagination, setPagination] = useState<ApplicationsPagination | null>(null);
  const [displayName, setDisplayName] = useState<string | null>(null);
  const [statusFilter, setStatusFilter] = useState<StatusFilterValue>("all");
  const [search, setSearch] = useState("");

  useEffect(() => {
    let cancelled = false;

    async function loadApplications() {
      // listApplications() itself never rejects (see api.ts) -- it reports
      // every failure, network-level included, through the discriminated
      // result below. This try/catch is a second line of defense in case
      // that contract is ever broken by a future edit, so a surprise
      // rejection still lands on the error state instead of leaving the
      // page stuck on "Loading..." with an unhandled rejection in the
      // console.
      try {
        const result = await listApplications();
        if (cancelled) return;

        if (!result.ok) {
          if (result.status === 401 || result.status === 403) {
            // 401 (not signed in) and 403 (signed in, no resume linked yet --
            // ticket 95e99a7) both land here: both mean "onboarding isn't
            // done", and "/" is where both halves of onboarding happen.
            // Replace, not push -- see router.tsx's module comment on why a
            // redirect the user didn't ask for shouldn't leave "/dashboard"
            // as a Back-able history entry.
            setState("redirecting");
            navigate("/", { replace: true });
            return;
          }
          setState("error");
          return;
        }

        setApplications(result.data.applications);
        setPagination(result.data.pagination);
        setState("loaded");
      } catch {
        if (!cancelled) setState("error");
      }
    }

    loadApplications();

    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    let cancelled = false;

    async function loadSessionDerivedState() {
      // getSession() itself never rejects (see api.ts); guarded the same
      // way as loadApplications() above for the same reason. Any failure
      // here -- a rejection, a non-ok status, a malformed/unexpected body,
      // even a literal `null` -- must only ever mean "no name in the
      // greeting." It must never set `state` to "error": this effect has
      // nothing to do with whether the page loaded, only with how it
      // greets whoever is looking at it.
      try {
        const result = await getSession();
        if (cancelled) return;

        // Optional-chained on `.data` itself, not just `.data.user`: a 200
        // with a literal JSON `null` body is a real response a server can
        // send, and it parses to a JS `null`, not an object -- `data?.user`
        // alone still throws on that. ESLint/TS let the mistake through
        // because the declared type says `data` is always `{ user: ... }`,
        // but that's a compile-time promise about the shape, not a
        // runtime guarantee about what actually came back over HTTP.
        const email = result.ok ? result.data?.user?.email : undefined;
        if (typeof email === "string" && email.length > 0) {
          setDisplayName(deriveDisplayName(email));
        }
      } catch {
        // Swallow: see the comment above this function -- this effect
        // never reports failure as a page-level error.
      }
    }

    loadSessionDerivedState();

    return () => {
      cancelled = true;
    };
  }, []);

  /**
   * Applies a successful POST /applications/:id/not-interested result to
   * local state, so the row (and the counts/funnel/summary/pills derived
   * from `applications` below) reflect it immediately without a full
   * refetch. Keyed by id and otherwise a no-op if that id isn't in the
   * currently-loaded page -- defensive only; ApplicationRow can't call
   * this for an id that didn't come from this same `applications` list.
   */
  function handleMarkedNotInterested(applicationId: string, event: ApplicationStatusEventResponse) {
    setApplications((previous) =>
      previous.map((application) =>
        application.id === applicationId
          ? {
              ...application,
              currentStatus: event.status,
              statusHistory: [...application.statusHistory, event],
            }
          : application,
      ),
    );
  }

  /**
   * Re-fetches the full applications list and replaces local state with
   * whatever the server currently reports. Used when a dismiss attempt
   * 409s (ineligible_status): that means this row's assumed eligibility
   * was already stale by the time the click fired (the application's
   * status changed elsewhere -- another tab, an email-derived update --
   * since this page loaded), so a plain retry of the same request would
   * just 409 again against that same stale snapshot. Refreshing from the
   * server instead means the row (badge, and whether the button is even
   * still offered) reflects reality on the next render, rather than
   * leaving a dead-end "try again" on screen that cannot actually work.
   * Silent on failure here (keeps whatever was already loaded) -- the
   * inline error message ApplicationRow already shows is what tells the
   * user something didn't go as expected either way.
   */
  async function refetchApplications() {
    const result = await listApplications();
    if (result.ok) {
      setApplications(result.data.applications);
      setPagination(result.data.pagination);
    }
  }

  // Per-status counts across ALL loaded applications (not the
  // search/filter-narrowed subset below) -- the summary bar and the pill
  // counters must reflect what's actually loaded regardless of whatever
  // the user currently has filtered or searched for. Only the 9 known
  // statuses (APPLICATION_STATUSES, "not_interested" included as of ticket
  // f1c6cc0) are counted; a null ("no status yet") or unrecognized status
  // (see STATUS_META's lookup comment) simply isn't part of this funnel
  // summary.
  const counts = useMemo(() => {
    const base = Object.fromEntries(APPLICATION_STATUSES.map((status) => [status, 0])) as Record<
      ApplicationStatus,
      number
    >;
    for (const application of applications) {
      const status = application.currentStatus;
      if (status !== null && status in base) {
        base[status] += 1;
      }
    }
    return base;
  }, [applications]);

  // The list actually rendered: status-filtered, then search-filtered,
  // then backlog-first sorted -- in that order, though filter/search are
  // commutative with each other so the order between those two doesn't
  // matter, only that sorting happens last so it governs final render
  // order.
  const visibleApplications = useMemo(() => {
    const query = search.trim().toLowerCase();
    return applications
      .filter((application) => {
        if (statusFilter !== "all" && application.currentStatus !== statusFilter) {
          return false;
        }
        if (query.length === 0) return true;
        return (
          application.company.toLowerCase().includes(query) ||
          application.role.toLowerCase().includes(query)
        );
      })
      .sort((a, b) => {
        // Backlog applications represent things waiting on Nicole
        // specifically -- surfaced first, ahead of every other status.
        // Array.prototype.sort has been a STABLE sort since ES2019 (true
        // in Node 22 and every evergreen browser this app targets), so
        // this only ever reorders backlog-vs-non-backlog pairs; it never
        // disturbs relative order within either group.
        const aBacklog = a.currentStatus === "backlog" ? 0 : 1;
        const bBacklog = b.currentStatus === "backlog" ? 0 : 1;
        return aBacklog - bBacklog;
      });
  }, [applications, statusFilter, search]);

  if (state === "loading" || state === "redirecting") {
    // Deliberately bare: this is either a brief fetch-in-flight state or
    // about to be replaced by the splash page via navigate() above, so it
    // is not worth its own illustrated empty state.
    return (
      <main className="flex min-h-screen items-center justify-center bg-background text-foreground">
        <output className="text-sm text-muted-foreground">Loading your dashboard...</output>
      </main>
    );
  }

  if (state === "error") {
    return (
      <main className="flex min-h-screen flex-col items-center justify-center gap-2 bg-background px-4 text-center text-foreground">
        <p data-testid="dashboard-error" className="text-muted-foreground">
          Something went wrong loading your applications. Mind trying again?
        </p>
      </main>
    );
  }

  const greeting = getTimeOfDayGreeting(new Date());

  // Which mechanism produced an empty `visibleApplications` -- the status
  // filter, the search box, or both -- so the empty-state message can
  // name the actual reason instead of always blaming "search" (a status
  // pill with zero matches and no search text typed is not a search
  // result at all).
  const hasActiveStatusFilter = statusFilter !== "all";
  const hasActiveSearch = search.trim().length > 0;
  const emptyResultsMessage =
    hasActiveStatusFilter && hasActiveSearch
      ? "No applications match that status and your search."
      : hasActiveStatusFilter
        ? "No applications match that status."
        : "No applications match your search.";

  return (
    <main className="min-h-screen bg-background px-4 py-16 text-foreground">
      <div className="mx-auto max-w-4xl">
        <motion.div
          initial={{ opacity: 0, y: 12 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.4 }}
          className="mb-10"
        >
          <div className="flex items-start justify-between gap-4">
            <div>
              <p
                className="mb-1 text-sm font-medium text-muted-foreground"
                data-testid="dashboard-greeting"
              >
                {displayName ? `${greeting}, ${displayName}.` : `${greeting}.`}
              </p>
              <h1 className="text-3xl font-bold tracking-tight sm:text-4xl">Your applications</h1>
            </div>
            {/*
              Top-right, matching where Claude Duet places its own funnel
              graphic. StatusFunnel renders nothing (returns null) when
              every status it covers is at 0, so this is safe unconditionally
              -- including during the empty-applications state below.
            */}
            <div className="flex shrink-0 flex-col items-end gap-3">
              <StatusFunnel counts={counts} meta={STATUS_META} />
              {/*
                Ticket 3e9fd91: entry point to the Settings page, which
                owns the Gmail connect/disconnect control (ticket 3f76583)
                that used to render directly in this header -- Nicole
                didn't want that control so visible on the dashboard
                itself.
                Ticket e4a0d35 briefly made Settings the sole hub for
                search preferences too, removing this direct link.
                Ticket 97bde9a reverses that part: Nicole decided Settings
                and Preferences should be two separate, equal, top-level
                links from the dashboard, not nested -- a user with
                applications (so past the empty-state CTA) still needs
                /preferences reachable in one click, not two through
                Settings.
              */}
              <div className="flex flex-col items-end gap-1">
                <Link
                  to="/settings"
                  data-testid="settings-link"
                  className="whitespace-nowrap text-sm font-medium text-muted-foreground underline-offset-4 hover:text-foreground hover:underline"
                >
                  Settings
                </Link>
                <Link
                  to="/preferences"
                  data-testid="preferences-link"
                  className="whitespace-nowrap text-sm font-medium text-muted-foreground underline-offset-4 hover:text-foreground hover:underline"
                >
                  Search preferences
                </Link>
              </div>
            </div>
          </div>
          <p className="mt-2 text-lg text-muted-foreground" data-testid="dashboard-subtitle">
            {pagination && pagination.total > applications.length
              ? `Showing ${applications.length} of ${pagination.total} -- here's the latest status I've picked up for each.`
              : "Here's the latest status I've picked up for each one."}
          </p>
        </motion.div>

        {applications.length === 0 ? (
          <EmptyState />
        ) : (
          <>
            <StatusSummary counts={counts} meta={STATUS_META} />

            {/*
              No Card wrapper here (there briefly was one, to fix the
              pastel-badge-on-wrong-background bug -- see git history on
              this line): as of 2026-12-04's dot-on-neutral-pill rewrite,
              Badge always carries its own explicit bg-secondary
              background on the pill itself, so it renders correctly
              whether or not a Card sits behind it. Nicole also found the
              brown Card surface itself too heavy for this row once she
              saw it live, so it's removed rather than left in for no
              remaining reason.
            */}
            <div className="mb-4 flex flex-col gap-3">
              <StatusFilterPills
                meta={STATUS_META}
                counts={counts}
                active={statusFilter}
                onChange={setStatusFilter}
              />
              <input
                type="search"
                value={search}
                onChange={(event) => setSearch(event.target.value)}
                placeholder="Search by company or role..."
                aria-label="Search applications by company or role"
                data-testid="application-search"
                className="h-9 w-full rounded-md border border-border bg-background px-3 text-sm text-foreground placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring sm:w-64"
              />
            </div>

            {visibleApplications.length === 0 ? (
              <p
                data-testid="application-list-empty"
                className="py-10 text-center text-sm text-muted-foreground"
              >
                {emptyResultsMessage}
              </p>
            ) : (
              <motion.div
                initial="hidden"
                animate="visible"
                variants={{
                  hidden: {},
                  visible: { transition: { staggerChildren: 0.04 } },
                }}
                className="flex flex-col gap-1"
                data-testid="application-list"
              >
                {visibleApplications.map((application) => (
                  <ApplicationRow
                    key={application.id}
                    application={application}
                    onMarkedNotInterested={handleMarkedNotInterested}
                    onStatusConflict={refetchApplications}
                  />
                ))}
              </motion.div>
            )}
          </>
        )}
      </div>
    </main>
  );
}

/**
 * One row per application: company + role on one line, status badge
 * inline -- no card chrome (no border/shadow/padding-heavy container).
 * Replaces the old grid-of-cards ApplicationCard (ticket 00bd656).
 *
 * Every status gets a visible accent (a solid left border in that status's
 * own STATUS_COLOR_HEX color, via STATUS_ROW_ACCENT_CLASS, plus a faint
 * tinted background in the same color) -- see statusVisuals.ts for why
 * that map's values are literal strings, not built from STATUS_COLOR_HEX
 * dynamically. Originally (pre-ticket ce4e2a0) this accent was
 * backlog-only (#caa569): backlog is still additionally sorted first by
 * the caller, so "stuck waiting on Nicole specifically" still gets both
 * position AND a prominent color -- but NOT, contrary to what this comment
 * previously claimed, "the most attention-grabbing color in the palette":
 * against this app's real (always-dark, #171513) background, backlog's
 * ~7.89:1 contrast is outranked by applied, heard_back and interviewing's
 * un-tonedown contrast. See statusVisuals.ts's STATUS_ROW_ACCENT_CLASS
 * comment for the full before/after reasoning -- applied in particular was
 * the actual highest-contrast (~15.07:1, the brightest border on the whole
 * dashboard, not backlog) until Nicole approved toning it down to ~6.03:1 (`/60`).
 * Every other status now gets its own accent too, instead of the flat
 * border-l-transparent it used to fall back to. A null or unrecognized
 * status (see the comment on `meta` below) still falls back to
 * border-l-transparent -- this build has no color to use for a status it
 * doesn't know about.
 */
function ApplicationRow({
  application,
  onMarkedNotInterested,
  onStatusConflict,
}: {
  application: ApplicationResponse;
  onMarkedNotInterested: (applicationId: string, event: ApplicationStatusEventResponse) => void;
  /** Called on a 409 (ineligible_status) response -- see its definition in DashboardPage for why. */
  onStatusConflict: () => Promise<void>;
}) {
  const [isSubmitting, setIsSubmitting] = useState(false);
  // Shown inline rather than silently retried or swallowed -- a failed
  // dismiss (network blip, the application having moved to an ineligible
  // status in another tab since this page loaded, etc.) must not look like
  // it succeeded.
  const [actionError, setActionError] = useState<string | null>(null);

  const status = application.currentStatus;
  // Indexing with a value JSON actually sent, not the type-level
  // guarantee: STATUS_META is exhaustive against *this build's*
  // ApplicationStatus, but a deployed web bundle can lag behind a newer
  // apps/api that already returns a status this map doesn't know about
  // yet. In that case `meta` is genuinely undefined at runtime even though
  // TypeScript thinks every ApplicationStatus is covered.
  const meta = status ? STATUS_META[status] : null;
  // null means "no status events yet" (a real, distinct state); an
  // unmapped non-null status means "this page doesn't recognize that
  // status," which must not be displayed the same way -- showing "No
  // status yet" for it would misreport an application that does have a
  // status as having none.
  const label = status === null ? "No status yet" : (meta?.label ?? status);
  // Same forward-compat reasoning as `meta` just above: STATUS_ROW_ACCENT_CLASS
  // is exhaustive against *this build's* ApplicationStatus, but a runtime
  // status this build doesn't recognize yet (or null, "no status events
  // yet") must not guess a color -- it falls back to border-l-transparent,
  // same as today, via the `?? "border-l-transparent"` below.
  const accentClass = status ? STATUS_ROW_ACCENT_CLASS[status] : undefined;
  // Ticket f1c6cc0: only offered pre-apply (backlog/needs_action) -- this
  // is "I don't want this one", not "withdraw an application I already
  // sent" (a different, harder question this ticket deliberately doesn't
  // solve).
  const isDismissible = status !== null && DISMISSIBLE_STATUSES.includes(status);

  async function handleNotInterested() {
    setIsSubmitting(true);
    setActionError(null);
    const result = await markNotInterested(application.id);
    setIsSubmitting(false);
    if (!result.ok) {
      if (result.status === 409) {
        // Stale assumption, not a transient failure -- this application's
        // eligibility already changed (another tab, an email-derived
        // update, ...) by the time this click fired. A plain "try again"
        // would just 409 again against that same stale snapshot, so this
        // refreshes the whole list from the server instead: the badge and
        // button above update to match reality, and the message says so
        // rather than inviting a retry that can't succeed.
        setActionError("This application's status changed elsewhere -- refreshing...");
        try {
          await onStatusConflict();
        } finally {
          // Clear the stale message once the refetch settles -- whether it
          // succeeded (the badge/button above now reflect reality) or
          // failed (a plain "try again" is the more honest message at that
          // point, not this one, which implies a refresh that already
          // happened).
          setActionError(null);
        }
        return;
      }
      setActionError("Couldn't update this one -- try again?");
      return;
    }
    onMarkedNotInterested(application.id, result.data);
  }

  return (
    <motion.div
      variants={{ hidden: { opacity: 0, y: 6 }, visible: { opacity: 1, y: 0 } }}
      transition={{ duration: 0.2 }}
      data-testid="application-row"
      data-status={status ?? "none"}
      className={cn(
        "flex items-center justify-between gap-3 rounded-md border-l-4 py-2 pl-3 pr-2",
        accentClass ?? "border-l-transparent",
      )}
    >
      <div className="flex min-w-0 items-baseline gap-2">
        <span className="font-medium">{application.company}</span>
        <span className="text-sm text-muted-foreground">{application.role}</span>
      </div>
      <div className="flex shrink-0 items-center gap-2">
        {actionError ? (
          <span className="text-xs text-destructive" data-testid="not-interested-error">
            {actionError}
          </span>
        ) : null}
        {isDismissible ? (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            data-testid="not-interested-button"
            onClick={handleNotInterested}
            disabled={isSubmitting}
          >
            {isSubmitting ? "Updating..." : "Not interested"}
          </Button>
        ) : null}
        <Badge variant={meta?.variant ?? "default"} data-testid="status-badge" className="shrink-0">
          {label}
        </Badge>
      </div>
    </motion.div>
  );
}

/**
 * A user with no applications yet. Matches the splash page's voice
 * (warm, first-person, no corporate "No data available") rather than a
 * blank page or a generic placeholder.
 *
 * Also carries the CTA into /preferences (ticket 6fd665c) -- exactly the
 * reachable, non-gating link the ticket asks for: a user who hasn't
 * configured what they're looking for is the one who most needs pointing
 * there, and this empty state is already the place that greets them.
 * Deliberately NOT a forced redirect to /preferences before this page
 * renders -- the ticket's own guidance prefers the simpler linked-page
 * approach unless a full gate were nearly free, and it isn't (it would
 * mean a new "has this user ever saved preferences" check on every
 * dashboard load, for a UX call the ticket explicitly leaves optional).
 */
function EmptyState() {
  return (
    <motion.div initial={{ opacity: 0 }} animate={{ opacity: 1 }} transition={{ duration: 0.4 }}>
      <Card data-testid="dashboard-empty-state">
        <CardContent className="flex flex-col items-center gap-3 py-16 text-center">
          <CardTitle className="text-xl">Nothing to show yet</CardTitle>
          <CardDescription className="max-w-sm text-base">
            Once you start applying, I'll pick up status updates from your inbox and they'll show up
            here automatically.
          </CardDescription>
          <Button asChild data-testid="preferences-cta">
            <Link to="/preferences">Tell me what you're looking for</Link>
          </Button>
        </CardContent>
      </Card>
    </motion.div>
  );
}
