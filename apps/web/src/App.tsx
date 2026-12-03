import { usePathname } from "@/lib/router";
import ConnectEmailPage from "@/pages/ConnectEmailPage";
import DashboardPage from "@/pages/DashboardPage";
import SplashPage from "@/pages/SplashPage";

export default function App() {
  const pathname = usePathname();

  if (pathname === "/connect-email") {
    return <ConnectEmailPage />;
  }

  if (pathname === "/dashboard") {
    return <DashboardPage />;
  }

  return <SplashPage />;
}
