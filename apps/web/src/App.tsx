import { useEffect } from "react";

import { usePathname } from "@/lib/router";
import { applyDarkTheme } from "@/lib/theme";
import DashboardPage from "@/pages/DashboardPage";
import PreferencesPage from "@/pages/PreferencesPage";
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
  useEffect(() => {
    function preventFallThroughNavigation(event: DragEvent) {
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

  return <SplashPage />;
}
