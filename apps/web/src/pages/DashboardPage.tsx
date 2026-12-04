import type {
  ApplicationResponse,
  ApplicationStatus,
  ApplicationsPagination,
} from "@friendly-job-finder/shared";
import { motion } from "framer-motion";
import { useEffect, useState } from "react";

import { Badge, type BadgeProps } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { getSession, listApplications } from "@/lib/api";
import { deriveDisplayName } from "@/lib/displayName";
import { getTimeOfDayGreeting } from "@/lib/greeting";
import { Link, navigate } from "@/lib/router";

type LoadState = "loading" | "redirecting" | "error" | "loaded";

const STATUS_META: Record<ApplicationStatus, { label: string; variant: BadgeProps["variant"] }> = {
  backlog: { label: "Backlog", variant: "backlog" },
  needs_action: { label: "Needs action", variant: "needs_action" },
  applied: { label: "Applied", variant: "applied" },
  heard_back: { label: "Heard back", variant: "heard_back" },
  interviewing: { label: "Interviewing", variant: "interviewing" },
  offer: { label: "Offer", variant: "offer" },
  rejected: { label: "Rejected", variant: "rejected" },
  closed: { label: "Closed", variant: "closed" },
};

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
 * for the greeting below, but deliberately in a SEPARATE effect rather than
 * alongside /applications in one Promise.all. Those are not the same
 * thing: Promise.all would keep its gating logic correct (still only
 * /applications' 401 redirects) but would still make /applications'
 * already-successful result wait on /auth/session before anything renders
 * -- a slow or hanging /auth/session would hold the whole page on
 * "Loading..." for no reason. Two independent effects mean /applications
 * drives `state` (loading/redirecting/error/loaded) entirely on its own
 * timing, and /auth/session only ever touches `displayName`, whenever it
 * happens to resolve -- even after the page has already rendered, even if
 * it never resolves at all.
 */
export default function DashboardPage() {
  const [state, setState] = useState<LoadState>("loading");
  const [applications, setApplications] = useState<ApplicationResponse[]>([]);
  const [pagination, setPagination] = useState<ApplicationsPagination | null>(null);
  const [displayName, setDisplayName] = useState<string | null>(null);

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

    async function loadDisplayName() {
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

    loadDisplayName();

    return () => {
      cancelled = true;
    };
  }, []);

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
              Persistent, not just the empty-state CTA: without this, a user
              who already has applications has no way back to /preferences
              at all once their dashboard is no longer empty (review finding
              on ticket 6fd665c's first round).
            */}
            <Link
              to="/preferences"
              data-testid="preferences-link"
              className="shrink-0 whitespace-nowrap text-sm font-medium text-muted-foreground underline-offset-4 hover:text-foreground hover:underline"
            >
              Edit search preferences
            </Link>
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
          <motion.div
            initial="hidden"
            animate="visible"
            variants={{
              hidden: {},
              visible: { transition: { staggerChildren: 0.08 } },
            }}
            className="grid gap-4 sm:grid-cols-2"
            data-testid="application-list"
          >
            {applications.map((application) => (
              <ApplicationCard key={application.id} application={application} />
            ))}
          </motion.div>
        )}
      </div>
    </main>
  );
}

function ApplicationCard({ application }: { application: ApplicationResponse }) {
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

  return (
    <motion.div
      variants={{ hidden: { opacity: 0, y: 10 }, visible: { opacity: 1, y: 0 } }}
      transition={{ duration: 0.3 }}
    >
      <Card className="h-full" data-testid="application-card">
        <CardHeader className="flex-row items-start justify-between gap-3 space-y-0">
          <div>
            <CardTitle className="text-xl">{application.role}</CardTitle>
            <CardDescription>{application.company}</CardDescription>
          </div>
          <Badge variant={meta?.variant ?? "default"} data-testid="status-badge">
            {label}
          </Badge>
        </CardHeader>
      </Card>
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
