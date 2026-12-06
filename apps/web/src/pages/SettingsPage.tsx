import { useEffect, useState } from "react";

import { GmailStatus } from "@/components/dashboard/GmailStatus";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { type SessionGmail, getSession } from "@/lib/api";
import { Link, navigate } from "@/lib/router";

type LoadState = "loading" | "redirecting" | "error" | "ready";

/**
 * Account-level settings, reachable from the dashboard (ticket 3e9fd91).
 * First (and so far only) section: Gmail connection status and the
 * disconnect/reconnect control that used to sit directly in DashboardPage's
 * header (ticket 3f76583) -- Nicole didn't want that control so visible on
 * the dashboard itself, but it still needed a home, hence this page.
 *
 * GmailStatus itself is unchanged -- same component, same props, same three
 * states (connected / partial-consent / disconnected, including the honest
 * revokedAtGoogle: false case). Only WHERE it renders moved.
 *
 * Auth gate: mirrors PreferencesPage's pattern exactly (see that page's
 * module comment) rather than inventing a new one -- GET /auth/session's
 * own 401 is what redirects to "/", the one place onboarding happens. This
 * page has no secondary data source the way DashboardPage does (listing
 * applications); GET /auth/session IS this page's one and only load, so
 * unlike DashboardPage's two-independent-effects split, a non-401 failure
 * here is treated as this page's own generic error state, not silently
 * swallowed.
 *
 * Structured as a stacked list of Card sections -- currently just "Gmail
 * connection" -- so a future section -- e.g. ticket 2876bb5's resume
 * management -- can be added below without restructuring the page.
 *
 * Ticket e4a0d35 briefly added a second "Search preferences" card here,
 * making this page the hub search preferences were reached through.
 * Ticket 97bde9a reversed that: Nicole decided Settings and Preferences
 * should be two separate, equal, top-level links from the dashboard (see
 * DashboardPage.tsx), not nested, so that card is gone again -- /preferences
 * is reached directly, not via this page.
 */
export default function SettingsPage() {
  const [loadState, setLoadState] = useState<LoadState>("loading");
  // Defaults to a fully-disconnected shape only once we know the session
  // load actually succeeded but the server didn't include `gmail` --
  // GmailStatus always needs a concrete SessionGmail to render, unlike
  // DashboardPage's "don't render until defined" treatment, because here
  // Gmail connection IS the page's primary content, not a secondary
  // header extra.
  const [gmail, setGmail] = useState<SessionGmail>({ connected: false, readonlyGranted: false });

  useEffect(() => {
    let cancelled = false;

    async function load() {
      try {
        const result = await getSession();
        if (cancelled) return;

        if (!result.ok) {
          if (result.status === 401) {
            // Replace, not push -- same reasoning as DashboardPage/
            // PreferencesPage's own 401 redirects (router.tsx's module
            // comment): an unasked-for redirect should not leave
            // "/settings" as a Back-able history entry.
            setLoadState("redirecting");
            navigate("/", { replace: true });
            return;
          }
          setLoadState("error");
          return;
        }

        // Optional-chained on `.data` itself, not just `.data.gmail` -- see
        // DashboardPage.tsx's comment on the same shape: a 200 with a
        // literal JSON `null` body is a real response a server can send.
        const sessionGmail = result.data?.gmail;
        if (sessionGmail) {
          setGmail(sessionGmail);
        }
        setLoadState("ready");
      } catch {
        if (!cancelled) setLoadState("error");
      }
    }

    load();

    return () => {
      cancelled = true;
    };
  }, []);

  if (loadState === "loading" || loadState === "redirecting") {
    return (
      <main className="flex min-h-screen items-center justify-center bg-background text-foreground">
        <output className="text-sm text-muted-foreground">Loading your settings...</output>
      </main>
    );
  }

  if (loadState === "error") {
    return (
      <main className="flex min-h-screen flex-col items-center justify-center gap-2 bg-background px-4 text-center text-foreground">
        <p data-testid="settings-error" className="text-muted-foreground">
          Something went wrong loading your settings. Mind trying again?
        </p>
      </main>
    );
  }

  return (
    <main className="min-h-screen bg-background px-4 py-16 text-foreground">
      <div className="mx-auto max-w-2xl">
        <div className="mb-10">
          <Link
            to="/"
            data-testid="back-to-dashboard-link"
            className="mb-1 inline-block text-sm font-medium text-muted-foreground underline-offset-4 hover:text-foreground hover:underline"
          >
            Back to dashboard
          </Link>
          <h1 className="text-3xl font-bold tracking-tight sm:text-4xl">Settings</h1>
        </div>

        <div className="flex flex-col gap-6">
          <Card data-testid="gmail-connection-card">
            <CardHeader>
              <CardTitle className="text-xl">Gmail connection</CardTitle>
            </CardHeader>
            <CardContent>
              <GmailStatus
                gmail={gmail}
                onDisconnected={() => setGmail({ connected: false, readonlyGranted: false })}
              />
            </CardContent>
          </Card>
        </div>
      </div>
    </main>
  );
}
