import type { ApplicationResponse, ApplicationStatus } from "@friendly-job-finder/shared";
import { motion } from "framer-motion";
import { useEffect, useState } from "react";

import { Badge, type BadgeProps } from "@/components/ui/badge";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { listApplications } from "@/lib/api";
import { navigate } from "@/lib/router";

type LoadState = "loading" | "redirecting" | "error" | "loaded";

const STATUS_META: Record<ApplicationStatus, { label: string; variant: BadgeProps["variant"] }> = {
  applied: { label: "Applied", variant: "applied" },
  interviewing: { label: "Interviewing", variant: "interviewing" },
  offer: { label: "Offer", variant: "offer" },
  rejected: { label: "Rejected", variant: "rejected" },
};

/**
 * The signed-in dashboard: every application GET /applications reports,
 * each with its current status.
 *
 * Auth gate: there is no separate "am I signed in" check before this. The
 * page makes the one request it needs anyway -- GET /applications -- and
 * treats a 401 from that exact call as "not signed in" (apps/api's
 * requireSession answers 401 uniformly for a missing, malformed, unknown or
 * expired session; see apps/api/src/auth/session.ts). A separate GET
 * /auth/session call first would add a network round trip and open a race
 * (the session could lapse between the two calls) for no benefit: this
 * route has nothing to show a signed-out visitor either way, so the one
 * call already answers both "can I see this" and "what do I show".
 */
export default function DashboardPage() {
  const [state, setState] = useState<LoadState>("loading");
  const [applications, setApplications] = useState<ApplicationResponse[]>([]);

  useEffect(() => {
    let cancelled = false;

    async function load() {
      const result = await listApplications();
      if (cancelled) return;

      if (!result.ok) {
        if (result.status === 401) {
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
      setState("loaded");
    }

    load();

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

  return (
    <main className="min-h-screen bg-background px-4 py-16 text-foreground">
      <div className="mx-auto max-w-4xl">
        <motion.div
          initial={{ opacity: 0, y: 12 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.4 }}
          className="mb-10"
        >
          <h1 className="text-3xl font-bold tracking-tight sm:text-4xl">Your applications</h1>
          <p className="mt-2 text-lg text-muted-foreground">
            Here's the latest status I've picked up for everything you're tracking.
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
  const meta = application.currentStatus ? STATUS_META[application.currentStatus] : null;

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
            {meta?.label ?? "No status yet"}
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
 */
function EmptyState() {
  return (
    <motion.div initial={{ opacity: 0 }} animate={{ opacity: 1 }} transition={{ duration: 0.4 }}>
      <Card data-testid="dashboard-empty-state">
        <CardContent className="flex flex-col items-center gap-2 py-16 text-center">
          <CardTitle className="text-xl">Nothing to show yet</CardTitle>
          <CardDescription className="max-w-sm text-base">
            Once you start applying, I'll pick up status updates from your inbox and they'll show up
            here automatically.
          </CardDescription>
        </CardContent>
      </Card>
    </motion.div>
  );
}
