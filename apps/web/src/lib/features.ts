/**
 * Master switch for every user-visible ApplyBot surface.
 *
 * Turned OFF 2026-12-15 by Nicole's decision (ticket 028607b): form-filling
 * agents hit problems applying for jobs constantly, the rest of the app is
 * already valuable, and ApplyBot can come back when there are spare cycles.
 * This is a HIDE, not a removal. The engine underneath is intact and
 * deliberately kept: apps/api/src/applybot/**, the worker script, the
 * migrations, the application-preferences data model and API routes, and
 * ApplicationPreferencesPage all still exist, and so do their tests.
 *
 * To bring ApplyBot back, change `false` to `true` on the line below.
 * That restores, with no other change:
 *   1. the "Apply with ApplyBot" button on each application card (and its
 *      "coming soon" line),
 *   2. the "Want me to apply for you?" nudge on the dashboard,
 *   3. the "ApplyBot preferences" link in the dashboard header,
 *   4. the /application-preferences route.
 *
 * A constant, not an env var, on purpose: nothing to configure, and the
 * revert is a one-character diff. Tests force this value either way via
 * vi.mock("@/lib/features") so the enabled behaviour keeps its coverage.
 */
export const APPLYBOT_UI_ENABLED = false;

/**
 * Ticket bc73c22: gates GmailScaffoldSection, a UI-only preview (hard-coded
 * fixtures, no Gmail API, no classifier, no network, no database) of the
 * Gmail status-check and email-import UX -- built to let Nicole judge the
 * shape before paying for the real backend (904e7bc, c7015f7).
 *
 * As of ticket 7b83601, this gates a SECTION rather than a standalone
 * route -- DashboardPage.tsx renders GmailScaffoldSection directly on the
 * real dashboard (between the status filter pills and the application
 * cards) when this is true. Same mechanism, same posture, as
 * APPLYBOT_UI_ENABLED above: with the flag false (the shipped default), a
 * real user's dashboard -- in dev or in production -- shows nothing from
 * this section.
 *
 * Ticket c8c57e9 removed the standalone /dev/gmail-scaffold route
 * (GmailScaffoldPage.tsx) entirely and added a SECOND, independent gate on
 * the dashboard mount: `lastSearchRun !== null`. That second gate is not
 * about hiding scaffolding -- it is the real, permanent product rule that
 * a user who has never run a search sees neither button, flag aside. See
 * GmailScaffoldSection.tsx's own module comment for the full detail.
 *
 * Flip this to `true` locally to view it on /dashboard (on an account that
 * has run at least one search) -- Vite's dev server picks up the edit via
 * HMR, no restart needed. See GmailScaffoldSection.tsx's own module
 * comment for exactly what is faked and why.
 */
export const GMAIL_UI_SCAFFOLD_ENABLED = false;
