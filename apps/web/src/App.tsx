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

  if (pathname === "/dashboard") {
    return <DashboardPage />;
  }

  if (pathname === "/preferences") {
    return <PreferencesPage />;
  }

  return <SplashPage />;
}
