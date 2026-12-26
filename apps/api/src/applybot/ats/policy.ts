import type { AtsVendor } from "./types.js";

/**
 * The destination policy SEAM (design §7.3). Ticket 4a812f0 ships the
 * seam and the cautious defaults; ticket #9 populates the table from
 * Nicole's `e8ee08b` decision.
 *
 *     destinationPolicy(url, vendor) -> "automate" | "prepare_only" | "never"
 *
 * Consulted in `plan` step 2 -- before the form is read in detail and long
 * before anything is filled.
 *
 * EVERY DEFAULT IS THE CAUTIOUS ONE, so her decision can only ever LOOSEN
 * them:
 *
 *   never         USAJOBS (login wall, §6.4), and any destination whose
 *                 terms we know prohibit automated submission.
 *   prepare_only  any destination with an invisible bot check -- on
 *                 current evidence (§2.2) all of them -- and any vendor
 *                 with no adapter.
 *   automate      NOTHING, until she says so.
 *
 * THE PRODUCT FACT THAT FOLLOWS, and it is not a rough edge: every ATS we
 * measured ships an invisible bot check, so prepare_only applies to all
 * of them, so **until e8ee08b is decided ApplyBot never submits anything
 * to anyone, whatever a user sets their submission mode to.** §5.4's
 * positive verdict is unreachable by POLICY, not because the test is too
 * strict -- the test is never run.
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
 * DELIBERATELY EMPTY, and a test asserts it stays empty until #9.
 *
 * This is the row Nicole's decision adds to. Leaving it as an empty list
 * rather than as a missing concept is the point of a seam: #9 adds
 * entries, and nothing else in the pipeline has to change shape.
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
