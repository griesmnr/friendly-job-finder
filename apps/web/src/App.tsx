import { useEffect } from "react";

import { APPLYBOT_UI_ENABLED, GMAIL_UI_SCAFFOLD_ENABLED } from "@/lib/features";
import { usePathname } from "@/lib/router";
import { applyDarkTheme } from "@/lib/theme";
import ApplicationPreferencesPage from "@/pages/ApplicationPreferencesPage";
import DashboardPage from "@/pages/DashboardPage";
import GmailScaffoldPage from "@/pages/GmailScaffoldPage";
import PreferencesPage from "@/pages/PreferencesPage";
import SettingsPage from "@/pages/SettingsPage";
import SplashPage from "@/pages/SplashPage";

export default function App() {
  const pathname = usePathname();

  // Belt-and-suspenders with index.html's static class="dark": that covers
  // the real app's first paint with no flash, this covers every other way
  // App can end up on screen -- tests render <App /> directly without ever
  // loading index.html, so without this a test is the one place the app
  // would NOT actually be dark.
  useEffect(() => {
    applyDarkTheme();
  }, []);

  // Page-level drag-drop guard (ticket fde660e). Flagged during review of
  // 647e650, which gave SplashPage's resume drop zone real onDrop/
  // onDragOver handling: that fix invites visitors to drag files at the
  // page, but dragging and releasing just outside the zone's bounds --
  // easy to do, since the zone is a modest-sized card, not the whole
  // viewport -- still fell through to the browser's own default
  // behavior, which is to navigate the entire SPA away to the raw dropped
  // file. That default fires per-event (dragover AND drop both need
  // preventDefault; dragover's is what tells the browser a custom drop
  // handler exists at all, without which the drop itself is never even
  // offered the chance), and it fires independently of whatever any
  // specific drop zone's own handlers do, because this is a bug in what
  // happens OUTSIDE those zones.
  //
  // Listening on `window` rather than inside SplashPage (or any other
  // page) is deliberate: this guards the whole layout, so any future page
  // that adds its own drop zone inherits the same safety net without
  // having to remember to add it itself.
  //
  // No double-handling with SplashPage's zone-specific handlers
  // (handleDragOver/handleDrop in SplashPage.tsx): preventDefault() is
  // idempotent, so calling it again here for a drag/drop that already had
  // it called inside the zone is a harmless no-op -- this listener never
  // needs to know whether some nested handler already ran. For a
  // drag/drop OUTSIDE any zone, this is the only thing calling
  // preventDefault() at all.
  //
  // Deliberately does nothing beyond preventDefault() for an
  // outside-the-zone drop: no hint, no toast. A silent no-op is zero-risk
  // and needs no new UI; a "drop it in the box above" hint would need a
  // generic, page-agnostic notification affordance this layout doesn't
  // have yet, which is more than this trivial/easy ticket's acceptance
  // criteria ask for. Revisit if a future ticket adds that affordance for
  // other reasons.
  //
  // Only guards drags that actually carry files (dataTransfer.types
  // includes "Files"). The ticket's bug is specifically about a dropped
  // FILE falling through to the browser's "navigate to it" default --
  // ordinary text drag-and-drop (e.g. dragging selected text into a
  // search box, DashboardPage.tsx's `type="search"` input) is a
  // legitimate, pre-existing browser behavior this guard must not touch.
  // Checking `types` rather than acting on every drop is what keeps that
  // working everywhere else on the page while still catching a near-miss
  // file drop, including one that lands on a text input.
  useEffect(() => {
    function preventFallThroughNavigation(event: DragEvent) {
      // The extra `?.` on `types` itself (not just on `dataTransfer`) is
      // deliberate, not just defensive style: a real browser's
      // DataTransfer always has a `types` array, but this guards against
      // any environment/polyfill that hands back a `dataTransfer` without
      // one, so a quirk there fails safe (no preventDefault, same as a
      // non-file drag) instead of throwing out of an event listener.
      if (!event.dataTransfer?.types?.includes("Files")) return;
      event.preventDefault();
    }

    window.addEventListener("dragover", preventFallThroughNavigation);
    window.addEventListener("drop", preventFallThroughNavigation);

    return () => {
      window.removeEventListener("dragover", preventFallThroughNavigation);
      window.removeEventListener("drop", preventFallThroughNavigation);
    };
  }, []);

  if (pathname === "/dashboard") {
    return <DashboardPage />;
  }

  if (pathname === "/preferences") {
    return <PreferencesPage />;
  }

  // Ticket f92db7c. Not linked from the dashboard header itself -- epic
  // c02e645 kept the "Preferences" -> "Search preferences" rename (child 3)
  // and this page's own entry point (child 4) as separate tickets, so two
  // look-alike "preferences" links never sit side by side in the header.
  // Ticket 476f4a3 (child 4) added that entry point as the dashboard nudge's
  // CTA instead (DashboardPage.tsx's ApplicationPreferencesNudge), shown
  // only to a user with at least one application and unconfigured
  // preferences -- so this route is reachable, just not from the header.
  // Hidden with the rest of ApplyBot (lib/features.ts): falls through to the
  // default page below, like any unknown path.
  if (APPLYBOT_UI_ENABLED && pathname === "/application-preferences") {
    return <ApplicationPreferencesPage />;
  }

  // Ticket bc73c22: same hidden-route mechanism as ApplyBot's routes just
  // above. GMAIL_UI_SCAFFOLD_ENABLED ships `false`, so this never matches
  // in a real build and a real user falls through to SplashPage below --
  // see GmailScaffoldPage.tsx's own module comment for the full
  // unreachability argument.
  if (GMAIL_UI_SCAFFOLD_ENABLED && pathname === "/dev/gmail-scaffold") {
    return <GmailScaffoldPage />;
  }

  if (pathname === "/settings") {
    return <SettingsPage />;
  }

  return <SplashPage />;
}
