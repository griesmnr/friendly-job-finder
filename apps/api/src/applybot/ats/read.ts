import type { Page } from "playwright";
import { type PageProbe, formPresent, probePage } from "../fields/inventory.js";
import { type ApplyFormResolution, resolveApplyForm } from "./apply-form.js";
import { genericAdapter } from "./adapters/generic.js";
import { type DestinationDecision, destinationPolicy } from "./policy.js";
import { type AtsResolution, resolveAts } from "./vendor.js";

/**
 * Layer 1 against a real page (design docs/applybot-form-filling.md 3):
 * "which ATS, where the apply form is, and the vendor's destination
 * policy."
 *
 * TWO PROBES, NOT ONE, and the order is the point. The first probe runs
 * with the GENERIC adapter, because at that moment we do not yet know
 * which vendor's rules we are allowed to use -- asking a vendor adapter
 * to scope the page before the page has identified itself would be
 * assuming the answer. Only once the fingerprint has named a vendor does
 * the second probe run with that vendor's form root, wrapper and
 * exclusions.
 *
 * The cost is one extra `page.evaluate` on a page we already have open,
 * and it buys the property that no vendor selector ever touches a page
 * that did not fingerprint as that vendor.
 *
 * THE URL READ IS `page.url()`, NOT THE STORED ONE. A posting URL can
 * redirect -- an employer's short link onto `jobs.lever.co`, a board
 * redirecting an old id -- and the vendor that matters is the one we
 * actually landed on. The stored `applications.job_url` is still what
 * resolution STARTED from, and is passed through for the error messages.
 */
export interface AtsPageContext {
  resolution: AtsResolution;
  probe: PageProbe;
  policy: DestinationDecision;
  applyForm: ApplyFormResolution;
}

export async function readAtsContext(page: Page): Promise<AtsPageContext> {
  const url = page.url();
  const firstPass = await probePage(page, genericAdapter);
  const resolution = resolveAts(url, { matchedVendors: firstPass.matchedVendors });

  const probe =
    resolution.adapter === genericAdapter
      ? firstPass
      : await probePage(page, resolution.adapter);

  return {
    resolution,
    probe,
    policy: destinationPolicy(url, resolution.vendor),
    applyForm: resolveApplyForm({
      postingUrl: url,
      vendor: resolution.vendor,
      formPresent: formPresent(probe),
      applyLinkHref: probe.applyLinkHref,
    }),
  };
}
