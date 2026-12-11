// Dependency-free leaf module, same discipline and the same reason as its
// sibling src/validation/constants.ts (ticket f24cbd3): this file MUST have
// zero imports. Both src/db/queries.ts and src/preferences/routes.ts need
// jobTitleKey, and anything the db layer depends on cannot live in a route
// module without creating a genuine import cycle back through
// db/queries.ts -- see constants.ts's header for the live probe that
// established that.

/**
 * The MATCHING KEY for a job title: one string that every spelling of the
 * same title collapses onto, so "a title the user has ever removed is never
 * auto-offered again" (ticket 43b1ee8, design ticket df070c1) cannot be
 * defeated by a different spelling of the same job.
 *
 * -----------------------------------------------------------------------
 * WHY THIS EXISTS -- IT IS NOT HYPOTHETICAL
 * -----------------------------------------------------------------------
 *
 * The first version of 43b1ee8 keyed seen_job_titles on the exact title
 * text. The fable review dismissed one form and had a SECOND RESUME
 * suggest another, and every variant below came back -- with the dismissed
 * row still sitting there beside a fresh, non-dismissed row for the new
 * spelling. The case-only variant is the one that matters most, because it
 * arrives through the real pipeline rather than by hand:
 * mergeTitleSuggestions (src/resumes/analysis.ts) dedupes
 * case-insensitively only WITHIN one resume, so one resume storing
 * "Software Engineer" and another storing "software engineer" is an
 * ordinary outcome, and findResumeTitleSuggestionsForUser's union
 * (case-sensitive, by design) keeps both.
 *
 * `lower(title)` alone was considered and is not enough: it fixes the
 * case-only row and nothing else -- not the apostrophes, not the accents,
 * not NFD, not a trailing period -- and folding accents in SQL would mean
 * the `unaccent` extension, which is a deployment dependency this app does
 * not have.
 *
 * -----------------------------------------------------------------------
 * WHAT IT FOLDS, IN ORDER
 * -----------------------------------------------------------------------
 *
 *  1. NFKC. Puts compatibility forms (a no-break space, a full-width
 *     letter, a ligature) onto their ordinary equivalents.
 *  2. NFD, then combining marks removed -- see the next section for the
 *     one deliberate narrowing. "Café" and "Cafe" agree, and so do the NFC
 *     and NFD encodings of the same visible string.
 *  3. Lowercase. "Software Engineer" and "software engineer" agree.
 *  4. Apostrophes: U+2018/U+2019/U+02BC all fold to a straight "'", so a
 *     model-written "Developer’s Advocate" and a typed "Developer's
 *     Advocate" agree.
 *  5. Whitespace runs collapse to one space, then trim, so a doubled space
 *     or stray padding is not a different title.
 *  6. Trailing "." and whitespace are stripped, so "Software Engineer."
 *     and "Software Engineer" agree. LEADING punctuation is left alone:
 *     nothing observed produces it, and stripping it starts eroding real
 *     titles.
 *
 * The result is never empty for a title that has any non-punctuation
 * content. For a degenerate all-punctuation title ("." or "..", which PUT
 * /preferences would accept as a non-empty string) step 6 would leave
 * nothing, which would collapse every such title onto one key; in that one
 * case the pre-step-6 value is kept instead, so those stay distinct.
 *
 * -----------------------------------------------------------------------
 * MARKS ARE STRIPPED ONLY WHERE THE BASE CHARACTER IS LATIN
 * -----------------------------------------------------------------------
 *
 * A bare `\p{M}` strip -- the shape the review recommended -- folds accents
 * correctly but also strips the vowel signs of Devanagari, Thai, Arabic and
 * Hebrew, where a combining mark is not decoration: it changes the word.
 * That would silently merge two genuinely different titles for a user
 * writing in those scripts, and merging is suppression -- the same class of
 * bug this ticket exists to fix, pointing the other way.
 *
 * So the strip is scoped to marks that follow a Latin base character. It
 * produces IDENTICAL results for every variant the review tabulated
 * (which are all Latin), and leaves scripts whose marks carry meaning
 * alone. The NFD normalisation in step 2 still runs for every script, so
 * the "NFC vs NFD of the same visible string" row holds everywhere, not
 * just in Latin.
 *
 * -----------------------------------------------------------------------
 * WHERE IT IS AND IS NOT USED
 * -----------------------------------------------------------------------
 *
 * ONLY the dismissal machinery compares by key: seen_job_titles' primary
 * key, the three statements that maintain it, and the subtraction in GET
 * /preferences/suggested-titles. Deliberately NOT applied to anything
 * else:
 *
 *  - findResumeTitleSuggestionsForUser's union still dedupes EXACTLY
 *    (ticket fcd575c's behaviour, untouched here -- out of 43b1ee8's
 *    scope). Two resumes can still offer two spellings of one title; what
 *    this key guarantees is that dismissing either suppresses both.
 *  - parseStringList still dedupes titleInclude exactly, so what the user
 *    sees and saves is her own text, byte for byte. A key is for matching,
 *    never for display, and never for storage in place of the title.
 */
export function jobTitleKey(title: string): string {
  const folded = title
    .normalize("NFKC")
    .normalize("NFD")
    // Only marks whose base is a Latin letter -- see the header.
    .replace(/(\p{Script=Latin})\p{M}+/gu, "$1")
    .toLowerCase()
    .replace(/[‘’ʼ]/g, "'")
    .replace(/\s+/g, " ")
    .trim();
  const trimmed = folded.replace(/[.\s]+$/u, "");
  // An all-punctuation title would otherwise key to the empty string and
  // collide with every other one -- see the header.
  return trimmed === "" ? folded : trimmed;
}
