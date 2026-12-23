/**
 * HOW AN APPLICATION WITH NO KNOWN JOB TITLE IS NAMED IN THE UI
 * (ticket a4a782c).
 *
 * `role` is nullable as of migration 1798200000000 because the email import
 * can be certain an application was made and certain of the employer while
 * the email never names a title -- 42 of the 53 messages Nicole's real import
 * could not resolve, seventeen of them at confidence 100. Those rows exist
 * now, so something has to be rendered where a title would go.
 *
 * THE RULE: say so, in words, and do not dress it up. Not an empty gap (which
 * reads as a layout bug), not an em dash or "--" (which reads as a value the
 * app failed to load), and not a plausible-sounding guess. The user can tell
 * at a glance that the app knows it does not know, which is the difference
 * between a row she will correct and a row she will distrust.
 *
 * SHORT, because Nicole has twice said screen space is tight: two words, 12
 * characters -- shorter than "Not interested" (14), the longest STATUS_META
 * label the dashboard row already carries, so this adds no new worst case to
 * the overflow geometry that ticket d2449cf measured and fixed.
 *
 * Not italicised or greyed differently from a real title either: the role
 * sits in muted small text already, and a second typographic signal would
 * cost the row's visual rhythm for information the words themselves carry.
 */
export const UNKNOWN_ROLE_LABEL = "Unknown role";

/**
 * The job title to display for an application or import candidate, which is
 * the stored title when there is one and UNKNOWN_ROLE_LABEL when there is
 * not.
 *
 * One function rather than `role ?? UNKNOWN_ROLE_LABEL` at each site, so the
 * next render site cannot quietly pick a different word -- "Unknown", "No
 * title", "(none)" -- and so the dashboard's search box can match the same
 * text the row shows.
 */
export function roleLabel(role: string | null): string {
  return role ?? UNKNOWN_ROLE_LABEL;
}
