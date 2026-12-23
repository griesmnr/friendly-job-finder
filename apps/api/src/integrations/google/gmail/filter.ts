/**
 * THE GMAIL-SIDE QUERY, which is the cost lever for the whole import.
 *
 * Classification is the expensive half of an email scan, not fetching:
 * roughly $0.0024 per email reaches Claude, while a messages.list page of
 * 500 ids costs one HTTP request. So the only thing that decides whether a
 * first run costs cents or tens of dollars is how many messages get past
 * this query, and every decision in this file is about that number.
 *
 * WHAT CHANGED FROM THE TICKET BODY, and why this file does not match it.
 * d50845b's body treated a known-ATS sender-domain list as the primary
 * filter with phrase matching as backup. Nicole's 126 real applied rows say
 * that weighting is inverted, and comment #1 on the ticket replaced it:
 *
 *  * Her postings span 19 distinct hostnames, and a large minority are
 *    company-direct (a company's own careers page, not an ATS).
 *  * THE POSTING HOST IS NOT THE SENDER DOMAIN. A Greenhouse-hosted posting
 *    very often mails its confirmation from the company's own address, so
 *    that histogram is evidence about DIVERSITY and cannot be read as a
 *    sender list. None of the domains below were inferred from it.
 *  * Any company-direct sender is therefore invisible to a domain list, and
 *    those are a large share of the real data.
 *
 * Hence the shape here: a UNION of phrase matches OR known-ATS senders, in
 * which THE PHRASE SET IS THE LOAD-BEARING HALF and the domain list is a
 * recall ADDITION, not the gate. Deleting the domain list would cost some
 * recall; deleting the phrase list would break the feature.
 *
 * The bias throughout is toward INCLUDING. A missed application is worse
 * than an extra candidate, because the classifier is the thing that rejects
 * non-applications and it is cheap relative to the value of an application
 * that never gets tracked at all.
 */

/**
 * How far back the first scan looks, in days.
 *
 * Nicole's decision, 2026-12-20: 90 days, then offer to go further back.
 * Worth knowing for anyone tuning this: her entire applied history at the
 * time of writing is 2026-11-30 to 2026-12-18 -- nineteen days -- so 90
 * covers it with 70 days to spare and the window is NOT the binding
 * constraint on her own validation run. The filter is.
 */
export const DEFAULT_LOOKBACK_DAYS = 90;

/**
 * THE FILTER. Both lists in one constant, deliberately, so they can be
 * tuned together without reading any logic -- the only code that consumes
 * them is buildApplicationMailQuery below.
 *
 * `phrases` is the gate. `senderDomains` is a recall addition on top of it.
 * That ordering is the correction in ticket comment #1 and is the thing to
 * preserve if this is ever rewritten.
 */
export const APPLICATION_MAIL_FILTER = {
  /**
   * THE LOAD-BEARING HALF: wording that application mail uses and ordinary
   * mail does not, whoever sent it. This is what catches the
   * company-direct senders a domain list cannot see.
   *
   * Chosen to be WIDE. Where a short phrase subsumes a longer one, only the
   * short one is listed, because Gmail's phrase search matches a token
   * sequence anywhere in the message: "your application" already matches
   * "thank you for your application" and "we have received your
   * application", so listing those separately would spend query budget to
   * match nothing new.
   *
   * Single bare tokens are used only where the word is itself
   * job-specific -- `applying`, `applicant`, `interview`. Note what is
   * deliberately NOT here: a bare `application`. In a software engineer's
   * inbox that word matches a large fraction of ordinary technical mail
   * ("web application", "application logs", "application error"), and it is
   * the one term that would turn this filter back into "classify
   * everything". The phrase forms above cover the application sense of it.
   *
   * Grouped by the stage of an application they belong to, so a gap is
   * visible as a missing group rather than a missing line.
   */
  phrases: [
    // Submitted / acknowledged.
    "applying",
    "applicant",
    "you applied",
    "your application",
    "application received",
    "application submitted",
    "application status",
    "application was sent",
    "application for the",
    "thank you for your interest",
    "your candidacy",
    "your submission",
    "your resume",
    "candidate profile",
    "talent community",
    // In progress.
    "interview",
    "online assessment",
    "coding challenge",
    "recruiting team",
    "hiring team",
    "talent acquisition",
    // Closed out.
    "other candidates",
    "not moving forward",
    "we regret to inform",
    "position has been filled",
    "no longer under consideration",
  ],

  /**
   * THE RECALL ADDITION: domains that applicant-tracking systems and job
   * platforms send their notifications FROM. Not a gate, and not sufficient
   * on its own -- see this file's header.
   *
   * Sourced from how these vendors' notification mail is addressed, NOT from
   * Nicole's posting-host histogram, which comment #1 rules out as evidence
   * about senders.
   *
   * ONE ENTRY PER VENDOR DOMAIN, NOT PER HOSTNAME. Gmail's `from:` matches a
   * domain and its subdomains, so `from:greenhouse.io` covers
   * boards.greenhouse.io, job-boards.greenhouse.io and
   * job-boards.eu.greenhouse.io at once. That matters: comment #1 points out
   * that three Greenhouse hostnames and two Built In hostnames already
   * appear in the real data, so any normalisation assuming one host per ATS
   * is wrong before it ships. Vendors that mail from a genuinely DIFFERENT
   * registrable domain than their product domain (Greenhouse's
   * greenhouse-mail.io, Workable's workablemail.com, Indeed's
   * indeedemail.com) need their own entry, since subdomain matching cannot
   * reach those.
   *
   * MEASURED AND CUT (ticket d5a1ecd, 2026-12-22): linkedin.com used to be
   * listed here alongside indeed.com and ziprecruiter.com as a "known cost
   * to revisit if a real run comes back expensive." A real run did: of 427
   * messages in Nicole's first scan, 79 were linkedin.com senders, and ZERO
   * of those 79 were an application -- 59 were the job-alert digests she has
   * tried and failed to disable ("I tried to turn off the notifications...
   * and I can't get it to turn off"), 14 were other noise, 6 were recruiter
   * outreach that produced nothing. At ~$0.0024/message classified that is
   * roughly a quarter of a one-dollar scan, every scan, for no recall this
   * filter would otherwise have missed -- her own LinkedIn applications
   * (summer, pre-dating any 90-day window) never got a reply anyway, so
   * removing the domain costs nothing in the window this filter actually
   * scans. It is gone from the list below, not just this comment.
   *
   * indeed.com and ziprecruiter.com are DELIBERATELY LEFT IN despite also
   * measuring zero applications in the same scan: unlike LinkedIn's 79, they
   * produced almost no traffic at all, so there is no measurement to act on.
   * Removing them on that basis would be acting on absence of evidence, not
   * evidence of absence -- re-measure before cutting either.
   */
  senderDomains: [
    // Applicant tracking systems.
    "greenhouse.io",
    "greenhouse-mail.io",
    "lever.co",
    "myworkday.com",
    "workday.com",
    "ashbyhq.com",
    "smartrecruiters.com",
    "icims.com",
    "taleo.net",
    "workable.com",
    "workablemail.com",
    "jobvite.com",
    "bamboohr.com",
    "successfactors.com",
    "recruitee.com",
    "teamtailor.com",
    "breezy.hr",
    "jazzhr.com",
    "pinpointhq.com",
    "rippling-ats.com",
    "eightfold.ai",
    "avature.net",
    "phenompeople.com",
    "dayforcehcm.com",
    "paylocity.com",
    "ultipro.com",
    "oraclecloud.com",
    // Public-sector hiring (NEOGOV runs governmentjobs.com).
    "governmentjobs.com",
    "neogov.com",
    // Job platforms and marketplaces. See the MEASURED AND CUT note above
    // -- linkedin.com was here and is deliberately removed, not forgotten.
    "indeed.com",
    "indeedemail.com",
    "ziprecruiter.com",
    "wellfound.com",
    "builtin.com",
    "otta.com",
    "welcometothejungle.com",
    // Assessment vendors -- mail from one of these means an application is
    // already in progress somewhere, even if its confirmation was missed.
    "hackerrank.com",
    "codesignal.com",
    "karat.io",
    "hirevue.com",
  ],
} as const;

/**
 * Ceiling on the built query, in characters.
 *
 * The query travels in the URL of a GET to users.messages.list, so an
 * unbounded list here eventually produces a request that fails as a whole
 * rather than a filter that is merely wide. 4000 is comfortably under the
 * ~8KB request-line limit Google's front end accepts and roughly double
 * today's query, so it is headroom for tuning rather than a straitjacket --
 * but it is asserted in test/gmail-filter.test.ts so that growing the lists
 * past it is a red test and not a production 400.
 *
 * If the lists ever genuinely need to exceed this, the fix is to run the
 * scan as TWO queries -- phrases, then senders -- and union the ids
 * client-side. It is a union already; nothing about the design forbids it.
 * The fix is never to silently drop terms.
 */
export const GMAIL_QUERY_MAX_CHARS = 4000;

export interface ApplicationMailQueryInput {
  /** End of the window -- "now". Injected so the query is testable. */
  now: Date;
  /** How far back to look. Defaults to DEFAULT_LOOKBACK_DAYS. */
  lookbackDays?: number;
}

/**
 * Builds the `q` for users.messages.list: a window bound ANDed with the
 * phrase-or-sender union.
 *
 * THE PARENTHESES AROUND THE UNION ARE LOAD-BEARING, and this is the one
 * place a plausible-looking simplification would break the feature
 * silently. Gmail's implicit AND binds tighter than `OR`, so the
 * unparenthesised form
 *
 *     after:123 "your application" OR from:greenhouse.io
 *
 * reads as `(after:123 AND "your application") OR from:greenhouse.io` --
 * i.e. every Greenhouse email ever received, with no window bound at all.
 * The window would appear to work (recent mail still matches) while the
 * scan quietly walked years of history. Wrapping the union restores
 * `after:123 AND (... OR ...)`.
 *
 * The bound is EPOCH SECONDS rather than Gmail's `after:YYYY/MM/DD` form,
 * which is interpreted in the mailbox owner's timezone and would make the
 * window's edge depend on a setting this code cannot see. Seconds since the
 * epoch are what Gmail's own search operators document for an exact bound
 * and are timezone-free.
 *
 * HER OWN SENT MAIL is excluded with `-from:me` (ticket d5a1ecd): the query
 * previously had no `in:inbox`, no `labelIds` and no `-from:me`, so
 * `users.messages.list` returned every reply she wrote and paid to classify
 * it -- 28 of the 427 messages in her first real scan. This excludes by the
 * From header only, so mail merely addressed to her or CC'ing her is
 * untouched; `me` rather than her literal address is what keeps this
 * correct in a codebase other people will use. One real, non-blocking loss
 * worth knowing: an apply-by-email flow would make her own sent message the
 * only record of that application, and this filter hides it from the scan.
 * Measured zero in her window (28 sent messages, 0 applications), but that
 * could change.
 *
 * WHAT ACTUALLY MAKES `-from:me` SAFE HERE, and what does not. It is
 * tempting to think `-from:me`'s POSITION relative to the union's outer
 * group is what matters -- it is not. `after:X -from:me ((phrases) OR
 * (senders))` has no top-level `OR`: at the top level there are exactly
 * three terms (`after:X`, `-from:me`, and the one parenthesised union), so
 * implicit AND joins all three regardless of which order they sit in. The
 * real hazard, the SAME one the union's own parens exist to prevent, is a
 * top-level `OR` -- which reappears the moment the union's wrapping paren
 * is lost, e.g.
 *
 *     after:X (-from:me (phrases) OR (senders))
 *
 * Despite `-from:me` still sitting "inside the outer group" here, this now
 * reads as `(-from:me AND (phrases)) OR (senders)`: the exclusion silently
 * applies to the phrase branch only, and every sender-matched message from
 * her own address is let back in. So the thing to preserve is not where
 * `-from:me` sits among the top-level terms, but that the union stays
 * wrapped as ONE group no matter what else is added beside it.
 *
 * The existing "wraps the whole union in parentheses" test below does NOT
 * catch this mutation: there is still exactly one top-level paren spanning
 * from right after `after:X` to the end of the string (it just encloses one
 * fewer level of nesting than it should), so that test's depth-returns-to-
 * zero-only-at-the-end check still passes. A second test closes that gap by
 * checking the group that opens immediately after `-from:me ` specifically
 * -- that it, not some other paren, is the one that closes at the very end.
 *
 * Spam and trash are excluded, but not here: users.messages.list omits them
 * unless `includeSpamTrash` is set, which the client leaves off by default
 * and exposes as an option (see client.ts).
 */
export function buildApplicationMailQuery(input: ApplicationMailQueryInput): string {
  const lookbackDays = input.lookbackDays ?? DEFAULT_LOOKBACK_DAYS;
  if (!Number.isFinite(lookbackDays) || lookbackDays <= 0) {
    throw new RangeError(
      `lookbackDays must be a positive number of days (got ${String(lookbackDays)}).`,
    );
  }

  const afterSeconds = Math.floor((input.now.getTime() - lookbackDays * 86_400_000) / 1000);

  // Phrases are quoted so Gmail treats each as a token SEQUENCE rather than
  // a bag of words -- unquoted, "your application" would match any message
  // containing both words anywhere, which is most of an inbox. Single-token
  // entries are quoted too; it is harmless and keeps one code path.
  const phraseTerms = APPLICATION_MAIL_FILTER.phrases.map((phrase) => `"${phrase}"`);
  const senderTerms = APPLICATION_MAIL_FILTER.senderDomains.map((domain) => `from:${domain}`);
  const unionGroup = `(${phraseTerms.join(" OR ")}) OR (${senderTerms.join(" OR ")})`;

  // `unionGroup` is wrapped in its OWN paren here, on top of the one it
  // already carries internally -- that double wrap, not -from:me's
  // position, is what keeps -from:me ANDed with the union as a whole rather
  // than with one branch of it. See the function's doc comment for why.
  const query = `after:${afterSeconds} (-from:me (${unionGroup}))`;

  if (query.length > GMAIL_QUERY_MAX_CHARS) {
    throw new RangeError(
      `The Gmail application-mail query is ${query.length} characters, over the ${GMAIL_QUERY_MAX_CHARS}-character ceiling. Trim APPLICATION_MAIL_FILTER or split the scan into two queries -- see GMAIL_QUERY_MAX_CHARS.`,
    );
  }

  return query;
}
