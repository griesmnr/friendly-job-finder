import { companyKey, sameApplication } from "../../validation/applicationMatchKey.js";

/**
 * THREAD GROUPING'S ONE COMPARISON (ticket 7e57bb7, step 3).
 *
 * Its own module, imported by ./scan.ts (which collapses a scan's candidates)
 * and by ./store.ts (whose approve-one guard refuses a second application for
 * a thread), because THERE MUST BE EXACTLY ONE OF IT. The adversarial review
 * found what happens otherwise: the rule below lived inside scan.ts's grouping
 * pass, the approve guard matched on thread id alone, and the two disagreed in
 * the one direction that loses a real application -- approving the second of a
 * thread's two genuinely distinct candidates answered `already_tracked` and
 * created nothing, which the UI renders as success.
 *
 * No cycle: this imports only the match key, and nothing in this feature
 * imports it back.
 */

/**
 * MAY THESE TWO (company, role) PAIRS, KNOWN TO SHARE A GMAIL THREAD, BE THE
 * SAME APPLICATION?
 *
 * Sharing a thread id is the IDENTITY; this is the one piece of evidence
 * allowed to contradict it.
 *
 * --------------------------------------------------------------------
 * AN UNKNOWN ROLE ON EITHER SIDE CONTRADICTS NOTHING
 * --------------------------------------------------------------------
 *
 * A thread is one conversation, so the ATS mail that names the role and the
 * recruiter reply that does not are the same application seen twice. A
 * missing title is the ABSENCE of evidence against the thread's identity, not
 * evidence for a second application -- and this is the asymmetry that makes
 * "the titled one wins" safe: it was the THREAD ID, never the title, that
 * established identity, so preferring a title over its own absence adds
 * information and merges nothing.
 *
 * --------------------------------------------------------------------
 * TWO *KNOWN AND DIFFERING* TITLES ARE NEVER THE SAME APPLICATION
 * --------------------------------------------------------------------
 *
 * This is the veto, and the review established it is MORE necessary than the
 * implementer argued: Gmail threads by `References` AND by same-subject,
 * same-sender proximity, and one employer's ATS confirmations carry identical
 * subjects. So two of Nicole's eleven Affirm confirmations, or ed55128's
 * measured Healthie prefix pair ("Staff Engineer" and "Staff Engineer,
 * Automation", both applications she actually made) sent in one week, can
 * plausibly share a thread. Grouping them is exactly the company-level merge
 * ed55128 measured as catastrophic.
 *
 * So when both sides name a title and `sameApplication` says those titles are
 * different applications, grouping DECLINES -- two rows, which is the only
 * direction this project has ever been willing to be wrong in: a duplicate is
 * a row she can see and delete (945e806), a merge is an application that never
 * existed (a4a782c).
 *
 * The company is compared the same way and for the same reason -- two
 * different employers named inside one thread are not one application --
 * through `companyKey` rather than `===`, so "Stripe" and "Stripe, Inc." are
 * still one employer. Both are ed55128's existing rules, used here only to
 * DECLINE. `applicationMatchKey.ts` is not touched and nothing about the key
 * is relaxed: grouping can only ever refuse to group, never force a match the
 * key would not make on its own terms.
 */
export function sameThreadApplication(
  companyA: string,
  roleA: string | null,
  companyB: string,
  roleB: string | null,
): boolean {
  if (companyKey(companyA) !== companyKey(companyB)) return false;
  if (roleA === null || roleB === null) return true;
  return sameApplication(companyA, roleA, companyB, roleB);
}
