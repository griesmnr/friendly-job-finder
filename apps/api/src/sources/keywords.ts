import type { SearchCriteria } from "./types.js";

/**
 * The adapter-side keyword prefilter shared by every source that has no
 * server-side search (all of them except USAJOBS; ticket e0a549a).
 *
 * `SearchCriteria.keywords` means "ANY of these phrases". Before e0a549a
 * the engine called each adapter once per phrase with a single `keyword`,
 * and every adapter applied that one keyword as a case-insensitive
 * substring of the title OR the full description. This keeps that exact
 * per-keyword test and ORs it across every keyword, so one call with N
 * keywords keeps precisely the union of what N single-keyword calls kept.
 *
 * This is a LOOSE NARROWING HINT, not the match decision: the engine's
 * deterministic word-boundary filter (src/search/filter.ts) decides what
 * actually becomes an application. Raw substring here is deliberately
 * looser than that filter, so it can only ever let extra postings through
 * to it, never hide a posting it would have matched.
 */

/**
 * The keywords an adapter should actually filter on: trimmed, lower-cased,
 * blank entries dropped, duplicates removed. An EMPTY result means "no
 * keyword restriction" (the same meaning an absent/empty single `keyword`
 * had before e0a549a) -- it does NOT mean "match nothing". The engine never
 * calls an adapter with no keywords (runJobSearch skips the run instead), so
 * that case is only reachable by a direct caller.
 */
export function activeKeywords(criteria: SearchCriteria): string[] {
  const raw = criteria.keywords;
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  for (const value of raw) {
    if (typeof value !== "string") continue;
    const keyword = value.trim().toLowerCase();
    if (keyword !== "") seen.add(keyword);
  }
  return [...seen];
}

/**
 * Whether any of `keywords` (already from `activeKeywords`, so lower-cased)
 * appears as a case-insensitive substring of any of `haystacks`. An empty
 * `keywords` list is no restriction and always matches. Each haystack is
 * lower-cased once, not once per keyword.
 */
export function matchesAnyKeyword(keywords: readonly string[], ...haystacks: string[]): boolean {
  if (keywords.length === 0) return true;
  const lowered = haystacks.map((text) => text.toLowerCase());
  return keywords.some((keyword) => lowered.some((text) => text.includes(keyword)));
}
