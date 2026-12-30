import type { AtsVendor } from "./types.js";

/**
 * The destination policy TABLE (design §7.3). Ticket 4a812f0 (child #4)
 * shipped this seam with cautious defaults and deliberately no populated
 * table. Ticket 4d41276 (child #9) is what populates it -- and the
 * populating is NICOLE'S DECISION on `e8ee08b` (2026-12-26): for a
 * destination where automated submission is disallowed or looks likely to
 * be penalised, ApplyBot prepares the application and the user presses
 * submit themselves.
 *
 *     destinationPolicy(url, vendor) -> "automate" | "prepare_only" | "never"
 *
 * Consulted in `plan` step 2 -- before the form is read in detail and long
 * before anything is filled.
 *
 * WHAT THE DECISION ACTUALLY CHANGED: NOTHING IN THIS TABLE. 4a812f0's
 * cautious defaults were built so the decision could only ever LOOSEN
 * them, and applied to §2.2's evidence it does not loosen them -- it
 * CONFIRMS them:
 *
 *   never         USAJOBS (login wall, §6.4), and any destination whose
 *                 terms we know prohibit automated submission. We know of
 *                 only USAJOBS; a second entry here waits for a second
 *                 destination we actually know that about, not for
 *                 symmetry.
 *   prepare_only  every vendor this app has an adapter for (Greenhouse,
 *                 Lever, Ashby) and every vendor it does not, because
 *                 §2.2 measured an invisible bot check on ALL THREE of
 *                 the ATSes we checked. A vendor adapter existing is not
 *                 evidence FOR automating it; it is how we know enough
 *                 about the destination to say "prepare_only" with a
 *                 specific reason instead of a generic one.
 *   automate      EMPTY. Deliberately so, and this is the output of a
 *                 decision, not an omission or a placeholder waiting on
 *                 one: §2.2's evidence is "every ATS we measured ships a
 *                 bot check, and whether it will CHALLENGE is not
 *                 knowable in advance," and Nicole's decision applied to
 *                 that evidence is prepare_only for all of them. There is
 *                 no destination this ticket's evidence supports adding
 *                 here. If a future ticket believes otherwise, that is a
 *                 product decision for Nicole to make, not a table edit to
 *                 make on her behalf.
 *
 * THE PRODUCT FACT THAT FOLLOWS, and it is not a rough edge: **ApplyBot
 * does not submit anything to anyone.** §5.4's positive verdict is
 * unreachable by POLICY, not because the test is too strict -- the test is
 * never run. This is true for every vendor measured, whatever a user sets
 * their submission mode to, and it is true by choice, not by an unfinished
 * seam: the seam is finished, and this is what it was finished to say.
 */
export type DestinationPolicy = "automate" | "prepare_only" | "never";

export interface DestinationDecision {
  policy: DestinationPolicy;
  /** Why, in a sentence the dashboard could show a user verbatim. */
  reason: string;
}

/**
 * Hosts that are `never`, and the only populated rows in this file.
 * Matched on the registrable suffix so a subdomain cannot step around it.
 */
const NEVER_HOST_SUFFIXES: readonly { suffix: string; reason: string }[] = [
  {
    suffix: "usajobs.gov",
    reason:
      "USAJOBS requires a signed-in account before an application can be started (design §6.4), so an automated run cannot reach the form at all.",
  },
];

/**
 * DELIBERATELY EMPTY. Not "empty until someone fills it in" -- #9 is the
 * ticket that was gated on Nicole's decision for exactly this table, and
 * her decision (`e8ee08b`) is that automated submission is unreachable on
 * every destination this app currently knows anything about. A test
 * asserts it stays empty, and the same test is the record that an empty
 * list here is this ticket's intended output, not a leftover TODO.
 *
 * The shape (a list, not a boolean or a missing concept) is still the
 * point: a future destination Nicole decides to allow is one entry here,
 * and nothing else in the pipeline has to change shape to carry it.
 *
 * READ THIS BEFORE ADDING AN ENTRY -- ADDING ONE, ON ITS OWN, CHANGES
 * NOTHING. Recorded by the `fable` review of 98c9697 (child #8), because
 * the next person here will reasonably expect otherwise. There are TWO
 * independent gates in front of the fill phase and this table is only the
 * first of them:
 *
 *   1. this allowlist, consulted by `destinationPolicy` below; and
 *   2. `userPresence`, which Nicole's 2026-12-29 decision ("Only when
 *      you're there") made a precondition of typing at all -- and whose
 *      production value is the hard-coded constant `"absent"`
 *      (../submission/index.ts's `buildSubmissionDependencies`), because
 *      no presence signal exists in this system yet.
 *
 * `permissionFor` (../submission/plan.ts) checks them in that order, so
 * allowlisting a host flips the recorded reason from `destination_policy`
 * to `user_not_present` and ApplyBot still types nothing. Making a
 * destination actually submittable means both: an entry here AND a real
 * presence signal carried across `resumeApplyJob`, which needs a column.
 * `fbf4c11` is the ticket that owns the flip, and this is the second half
 * of what it has to do.
 */
export const AUTOMATE_ALLOWLIST: readonly string[] = [];

export function destinationPolicy(rawUrl: string, vendor: AtsVendor | null): DestinationDecision {
  let host: string;
  try {
    const url = new URL(rawUrl);
    // Only http(s) reaches a form. A `file:`, `data:` or `about:` URL
    // parses perfectly well and is not a destination -- and `about:blank`
    // in particular is what a page reads as before anything has loaded.
    if (url.protocol !== "http:" && url.protocol !== "https:") {
      return {
        policy: "never",
        reason: `ApplyBot will not act on a ${url.protocol} destination; applications are http(s) pages.`,
      };
    }
    host = url.hostname.toLowerCase();
  } catch {
    // A destination we cannot even parse is not one we automate.
    return {
      policy: "never",
      reason: `ApplyBot could not read ${JSON.stringify(rawUrl)} as a URL, so it will not act on it.`,
    };
  }

  for (const entry of NEVER_HOST_SUFFIXES) {
    if (host === entry.suffix || host.endsWith(`.${entry.suffix}`)) {
      return { policy: "never", reason: entry.reason };
    }
  }

  if (AUTOMATE_ALLOWLIST.includes(host)) {
    return { policy: "automate", reason: `${host} is on the automate allowlist.` };
  }

  if (vendor === null) {
    return {
      policy: "prepare_only",
      reason:
        "ApplyBot does not recognise this application system, so it fills in what it can and hands the submit back to you.",
    };
  }

  return {
    policy: "prepare_only",
    reason:
      "Every application system ApplyBot has measured runs an invisible bot check, so ApplyBot prepares the application and hands the submit back to you.",
  };
}
