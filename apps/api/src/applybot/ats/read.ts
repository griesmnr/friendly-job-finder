import type { Page } from "playwright";
import { type PageProbe, formPresent, probePage } from "../fields/inventory.js";
import { genericAdapter } from "./adapters/generic.js";
import { type ApplyFormResolution, resolveApplyForm } from "./apply-form.js";
import { type DestinationDecision, destinationPolicy } from "./policy.js";
import type { AtsVendor } from "./types.js";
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

/**
 * How the destination policy is decided. ONE DEFAULT AND ONE OVERRIDE, and
 * the override exists for exactly one reason, named here so it is not
 * mistaken for a configuration seam:
 *
 * It was written for ticket 98c9697 (child #8), which had to prove that
 * the worker DOES reach `submit` for a `submit_on_behalf` job whose policy
 * permits it -- back when `AUTOMATE_ALLOWLIST` was empty and no real
 * destination permitted anything. "Prove reachability with a test-only
 * policy override rather than by changing the shipped table" was that
 * ticket's own acceptance criterion.
 *
 * TICKET `fbf4c11` (2026-12-30) CHANGED THE SHIPPED TABLE -- every http(s)
 * destination that is not on the `never` list now answers `automate`
 * (../ats/policy.ts), on Nicole's reversal of the prepare-only posture. So
 * the override is no longer how a test reaches the fill phase; it survives
 * for the OPPOSITE job, which is still worth doing from a test rather than
 * from the shipped table: pinning what a `never` or (historically)
 * `prepare_only` destination does, without having to find a real host that
 * answers that way.
 *
 * NOTHING IN PRODUCTION PASSES ONE. `buildSubmissionDependencies`
 * (../submission/index.ts) is the single production construction site and
 * it passes no policy at all, so the default below is the only policy a
 * real job is ever decided by.
 */
export type DestinationPolicyFn = (rawUrl: string, vendor: AtsVendor | null) => DestinationDecision;

export async function readAtsContext(
  page: Page,
  options: { destinationPolicy?: DestinationPolicyFn } = {},
): Promise<AtsPageContext> {
  const url = page.url();
  const firstPass = await probePage(page, genericAdapter);
  const resolution = resolveAts(url, { matchedVendors: firstPass.matchedVendors });

  const probe =
    resolution.adapter === genericAdapter ? firstPass : await probePage(page, resolution.adapter);

  return {
    resolution,
    probe,
    policy: (options.destinationPolicy ?? destinationPolicy)(url, resolution.vendor),
    applyForm: resolveApplyForm({
      postingUrl: url,
      vendor: resolution.vendor,
      formPresent: formPresent(probe),
      applyLinkHref: probe.applyLinkHref,
    }),
  };
}
