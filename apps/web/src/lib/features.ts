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
