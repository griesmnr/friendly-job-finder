import type { ApplicationStatus } from "@friendly-job-finder/shared";
import { motion } from "framer-motion";
import { useState } from "react";

import { Button } from "@/components/ui/button";

const STATUS_COPY: Record<ApplicationStatus, string> = {
  applied: "Applied",
  interviewing: "Interviewing",
  offer: "Offer",
  rejected: "Rejected",
};

const DEMO_STATUSES: ApplicationStatus[] = ["applied", "interviewing", "offer"];

export default function App() {
  const [index, setIndex] = useState(0);
  const status = DEMO_STATUSES[index];

  return (
    <main className="flex min-h-screen flex-col items-center justify-center gap-6 bg-background px-4 text-foreground">
      <h1 className="text-3xl font-bold tracking-tight">friendly-job-finder</h1>
      <p className="max-w-md text-center text-muted-foreground">
        Track your job applications end to end. This is a scaffold placeholder — the real dashboard
        lands in a later ticket.
      </p>

      <motion.div
        key={status}
        initial={{ opacity: 0, y: 8 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ duration: 0.25 }}
        className="rounded-md border border-border bg-muted px-4 py-2 text-sm font-medium"
        data-testid="status-pill"
      >
        Sample status: {STATUS_COPY[status]}
      </motion.div>

      <Button onClick={() => setIndex((i) => (i + 1) % DEMO_STATUSES.length)}>
        Cycle sample status
      </Button>
    </main>
  );
}
