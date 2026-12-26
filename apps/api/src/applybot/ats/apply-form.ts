import type { AtsVendor } from "./types.js";
import { atsAdapterFor } from "./vendor.js";

/**
 * Layer 1's second half (design §3): "Produces: which ATS, WHERE THE
 * APPLY FORM IS, and the vendor's destination policy."
 *
 * ---------------------------------------------------------------------
 * THE STORED POSTING SNAPSHOT, AND WHY IT TURNS OUT NOT TO MATTER HERE
 * ---------------------------------------------------------------------
 *
 * The ticket asks this file to absorb a design change that postdates §11:
 * `50c8135` found that nothing stored a posting's description and that
 * `JobSource` exposes only `search(criteria)`, so a closed posting cannot
 * be fetched back. It added `application_postings` (migration
 * 1797700000000), populated only for applications created by live search
 * -- never for a tracker import or an application the user typed in. The
 * ticket asks what this reader does when there is no snapshot, and says
 * failing clearly is a legitimate answer.
 *
 * MEASURED, because the honest answer turned on a fact rather than on a
 * preference: `application_postings` stores
 * `(application_id, description, location, location_type, pay_type,
 * commitment, captured_at)`. **It stores no URL of any kind** -- the
 * migration says so explicitly ("NOT STORED: externalId, dataSource,
 * postedAt, salaryRange, or anything else on NormalizedJob"). The only
 * URL anywhere in the schema is `applications.job_url`, which every
 * application has however it was created.
 *
 * So the snapshot contributes NOTHING to apply-form resolution, and the
 * live-search / hand-added distinction the ticket asks about does not
 * reach this layer at all. Resolution is `applications.job_url` plus the
 * rendered page, uniformly, for every application. That is a better
 * outcome than a branch would have been: one code path, exercised on
 * every run, instead of a rare second path that only a tracker-import
 * user would ever execute.
 *
 * What remains true, and is worth carrying forward rather than quietly
 * fixing here, is the THIRD case the ticket's framing implies: a
 * `job_url` that is a careers page, a search result or an aggregator
 * link, rather than a posting. For that this file does what the ticket
 * licenses -- it FAILS CLEARLY, with `kind: "not-found"` naming what it
 * had. It does not guess a URL. Guessing navigates a real browser session
 * at a page nobody chose, and §3's whole shape is that each layer may
 * only NARROW.
 */

export interface ApplyFormInput {
  /** `applications.job_url`: the only URL the schema has (see above). */
  postingUrl: string;
  /** Layer 1's identity answer. */
  vendor: AtsVendor | null;
  /** Did the rendered page fingerprint as an apply FORM (not just a posting)? */
  formPresent: boolean;
  /**
   * The href of the first apply link the page offered, if the adapter
   * named selectors for one and one matched. Read from the DOM, so it is
   * the vendor's own link rather than a URL we constructed.
   */
  applyLinkHref?: string | null;
}

export type ApplyFormResolution =
  /** The form is on the page already open. */
  | { kind: "already-here" }
  /** Navigate here; `source` records who said so. */
  | { kind: "navigate"; url: string; source: "apply-link" | "vendor-path" }
  /** Nothing identified an apply form. Loud, not silent. */
  | { kind: "not-found"; reason: string };

/**
 * Pure: everything it needs about the page is in `ApplyFormInput`, so the
 * whole decision table is testable without a browser. The browser half is
 * one `page.evaluate` in fields/inventory.ts.
 */
export function resolveApplyForm(input: ApplyFormInput): ApplyFormResolution {
  // The rendered page already IS the form. True for Greenhouse always,
  // and for Lever/Ashby when the stored job_url was already the apply
  // URL. Checked FIRST, and from the DOM rather than from the URL,
  // because a page that is showing us a form is not a page to navigate
  // away from whatever its URL looks like.
  if (input.formPresent) return { kind: "already-here" };

  const adapter = atsAdapterFor(input.vendor);

  // The vendor's own link, preferred over a URL we build: it survives a
  // vendor changing its path shape, which a constructed suffix does not.
  if (input.applyLinkHref) {
    const resolved = absolutise(input.applyLinkHref, input.postingUrl);
    if (resolved !== null) return { kind: "navigate", url: resolved, source: "apply-link" };
  }

  if (adapter.applyFormLocation.kind === "path-suffix") {
    const location = adapter.applyFormLocation;
    let url: URL;
    try {
      url = new URL(input.postingUrl);
    } catch {
      return {
        kind: "not-found",
        reason: `the stored job URL ${JSON.stringify(input.postingUrl)} is not a URL`,
      };
    }
    if (location.alreadyApplyUrl.test(url.pathname)) {
      // The URL says apply form, the DOM says no form. Believe the DOM:
      // the posting may be closed, or the vendor may have redesigned.
      // Either way there is nothing here to fill.
      return {
        kind: "not-found",
        reason: `${url.href} is already ${input.vendor}'s apply URL, but no apply form rendered on it`,
      };
    }
    url.pathname = `${url.pathname.replace(/\/$/, "")}${location.suffix}`;
    return { kind: "navigate", url: url.href, source: "vendor-path" };
  }

  return {
    kind: "not-found",
    reason:
      input.vendor === null
        ? `no apply form rendered at ${input.postingUrl}, and ApplyBot does not recognise the application system, so it has no apply URL to try`
        : `no apply form rendered at ${input.postingUrl}, and ${input.vendor}'s form is expected on the posting page itself`,
  };
}

function absolutise(href: string, base: string): string | null {
  try {
    const url = new URL(href, base);
    // http(s) only here as well as at navigation time (browser-job.ts's
    // assertNavigableUrl): a `javascript:` apply link should die at
    // resolution, not three calls later.
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    return url.href;
  } catch {
    return null;
  }
}
