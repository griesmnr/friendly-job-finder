import { motion } from "framer-motion";

import { Button } from "@/components/ui/button";
import { Link } from "@/lib/router";

/**
 * Placeholder destination for the "Connect your email" CTA. Real OAuth
 * (Gmail first, Outlook deferred) is a separate, later, security-sensitive
 * ticket -- this page exists purely so the CTA has somewhere real to land
 * and clearly reads as "not built yet" rather than a dead link or a 404.
 */
export default function ConnectEmailPage() {
  return (
    <main className="flex min-h-screen flex-col items-center justify-center gap-4 bg-background px-4 text-center text-foreground">
      <motion.div
        initial={{ opacity: 0, y: 8 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ duration: 0.35 }}
        className="max-w-md"
      >
        <span className="inline-block rounded-full bg-accent px-3 py-1 text-xs font-semibold uppercase tracking-wide text-accent-foreground">
          Coming soon
        </span>
        <h1 className="mt-4 text-3xl font-bold tracking-tight">Email connection isn't built yet</h1>
        <p className="mt-3 text-muted-foreground">
          Securely connecting your inbox so I can track replies, interview requests, and offers as
          they come in is next on the list. There's nothing to set up here yet — check back soon.
        </p>
        <Button asChild variant="outline" size="lg" className="mt-6" data-testid="back-to-splash">
          <Link to="/">Back to onboarding</Link>
        </Button>
      </motion.div>
    </main>
  );
}
