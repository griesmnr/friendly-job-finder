/**
 * Master switch for every user-visible ApplyBot surface.
 *
 * Turned OFF 2026-12-15 by Nicole's decision (ticket 028607b): form-filling
 * agents hit problems applying for jobs constantly, the rest of the app is
 * already valuable, and ApplyBot can come back when there are spare cycles.
 * That was a HIDE, not a removal: the engine underneath was kept intact
 * throughout -- apps/api/src/applybot/**, the worker script, the migrations,
 * the application-preferences data model and API routes, and
 * ApplicationPreferencesPage all still exist, and so do their tests.
 *
 * Turned back ON 2026-12-31 by Nicole's decision (ticket e5e0f10). Her own
 * test for this flag is SCHEDULE UNCERTAINTY, not risk -- "ApplyBot is a
 * perfect use of the feature flag because we are not sure when we're coming
 * back to that" (ticket 2dd48a2). That condition has stopped holding:
 * ApplyBot is what she dogfoods daily now, so there is nothing left to park.
 * This is not a claim that ApplyBot is finished -- it is not -- only that it
 * is no longer parked. Before this, the flag lived as an uncommitted local
 * edit on her machine while this file shipped `false` on `main`, which meant
 * every gate run had to set her edit aside and restore it -- a restore that
 * silently failed at least once (see CLAUDE.md's "`git apply` from a
 * SUBDIRECTORY" known trap).
 *
 * This restores, with no other change from the flag being off:
 *   1. the "Apply with ApplyBot" button on each application card, which
 *      posts to /applications/:id/applybot-jobs and shows "Added to
 *      ApplyBot's queue." (or a specific pause/error message) as a toast,
 *   2. the "Want me to apply for you?" nudge on the dashboard,
 *   3. the "ApplyBot preferences" link in the dashboard header,
 *   4. the /application-preferences route,
 *   5. the ApplyBot queue strip above the application list, showing counts
 *      of running/queued/waiting-on-you jobs,
 *   6. the "Needs your input" cards for jobs paused on a question only the
 *      user can answer.
 *
 * Still a constant, not an env var, on purpose: nothing to configure, and a
 * future flip back to `false` (e.g. if a half-built surface becomes
 * reachable to friends before it should be) is a one-character diff. Tests
 * force this value either way via vi.mock("@/lib/features") so the disabled
 * behaviour keeps its coverage too.
 */
export const APPLYBOT_UI_ENABLED = true;
