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
 * RENAMED from GMAIL_UI_SCAFFOLD_ENABLED by ticket 0022243. Originally
 * (ticket bc73c22) gated GmailScaffoldSection, a UI-only preview (hard-coded
 * fixtures, no Gmail API, no classifier, no network, no database) of the
 * Gmail status-check and email-import UX -- built to let Nicole judge the
 * shape before paying for the real backend (904e7bc, c7015f7).
 *
 * Ticket 0022243 made the email-IMPORT half of that section real (it now
 * calls apps/api/src/email/import/routes.ts for real, in
 * EmailToolsSection.tsx -- the renamed GmailScaffoldSection.tsx). The
 * status-CHECK half did not: 904e7bc, which would make "Update job statuses
 * from email" real, is still unbuilt, so that button is still exactly the
 * fixture it always was. The ticket's own instruction was explicit --
 * "do not leave a flag named 'scaffold' gating a shipped feature" -- so
 * this got renamed rather than left as-is, but it was NOT retired: one
 * genuinely-unfinished sibling still lives behind it, and shipping that
 * fixture unguarded to every real user would be worse than the stale name
 * it replaces. See EmailToolsSection.tsx's own module comment for the full
 * reasoning, including why two independent flags (one per button) was
 * considered and rejected as unrequested scope growth.
 *
 * Retire this flag for real once 904e7bc ships the status-check button's
 * real backend -- at that point every button behind this gate is real and
 * the gate has nothing left to justify it.
 *
 * Gates a SECTION on the real dashboard (ticket 7b83601) rather than a
 * standalone route -- DashboardPage.tsx renders EmailToolsSection directly
 * on the real dashboard (between the status filter pills and the
 * application cards) when this is true. Same mechanism, same posture, as
 * APPLYBOT_UI_ENABLED above: with the flag false (the shipped default), a
 * real user's dashboard -- in dev or in production -- shows nothing from
 * this section.
 *
 * Ticket c8c57e9 removed the standalone /dev/gmail-scaffold route
 * (GmailScaffoldPage.tsx) entirely and added a SECOND, independent gate on
 * the dashboard mount: `lastSearchRun !== null`. That second gate is not
 * about hiding scaffolding -- it is the real, permanent product rule that
 * a user who has never run a search sees neither button, flag aside. See
 * EmailToolsSection.tsx's own module comment for the full detail.
 *
 * Flip this to `true` locally to view it on /dashboard (on an account that
 * has run at least one search) -- Vite's dev server picks up the edit via
 * HMR, no restart needed. Nicole's own working copy keeps this on `true`
 * for exactly that reason; the committed default stays `false`.
 */
export const GMAIL_EMAIL_TOOLS_UI_ENABLED = false;
