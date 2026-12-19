import { GmailScaffoldSection } from "@/components/dashboard/GmailScaffoldSection";

/**
 * Ticket bc73c22 built this page; ticket 7b83601 moved all of its actual
 * content into GmailScaffoldSection.tsx so the same preview can also be
 * embedded on the real dashboard (where Nicole asked to see it, in the gap
 * between the status filter pills and the application cards). This page is
 * now just that section inside a standalone, centered layout -- see
 * GmailScaffoldSection.tsx's own module comment for what every state is,
 * why each "honest case" is there, and why none of it is reachable by a
 * real user.
 *
 * Kept (rather than deleted) alongside the dashboard embedding: it costs
 * nothing extra now that the content lives in one shared component, it's
 * already covered by GmailScaffoldPage.test.tsx, and it gives a route that
 * shows only this preview with nothing else on screen -- useful for judging
 * the states in isolation, same way the dashboard embedding is for judging
 * them in context. Still gated by the same GMAIL_UI_SCAFFOLD_ENABLED flag,
 * via the route check in App.tsx.
 */
export default function GmailScaffoldPage() {
  return (
    <div className="mx-auto max-w-2xl p-6">
      <GmailScaffoldSection />
    </div>
  );
}
