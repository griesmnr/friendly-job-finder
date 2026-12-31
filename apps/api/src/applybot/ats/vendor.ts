import { ashbyAdapter } from "./adapters/ashby.js";
import { genericAdapter } from "./adapters/generic.js";
import { greenhouseAdapter } from "./adapters/greenhouse.js";
import { leverAdapter } from "./adapters/lever.js";
import type { AtsAdapter, AtsVendor } from "./types.js";

/**
 * Layer 1, design §3: "Vendor resolution (adapter, from the URL + a
 * per-vendor DOM fingerprint)."
 *
 * TWO SOURCES, AND THEY ARE NOT INTERCHANGEABLE -- this is the whole
 * design of this file:
 *
 *   The URL answers "whose system is this?" It is right about the vendor
 *   even on an embedded board (`?gh_jid=` on the employer's own domain)
 *   and it is available BEFORE anything renders, which is what
 *   destinationPolicy() (§7.3) and apply-form resolution need.
 *
 *   The DOM fingerprint answers "is this the form this adapter was
 *   written against?" That is a different question, and it is the only
 *   one that licenses running vendor SELECTORS over a page. §3.1's named
 *   failure mode for per-ATS adapters is SILENT DRIFT: "Greenhouse
 *   renames something, the selector stops matching, and the adapter
 *   either finds nothing (loud, fine) or finds the wrong element (silent,
 *   bad)."
 *
 * So the two results are kept apart rather than merged:
 *
 *   `vendor`        -- identity. URL or DOM, either is enough.
 *   `adapterVendor` -- licence to use the adapter's DOM RULES. DOM ONLY.
 *
 * A `jobs.lever.co` URL whose fingerprint no longer matches therefore
 * keeps its identity (policy and URL resolution still work) but falls
 * back to the generic extractor rather than aiming stale selectors at a
 * redesigned page. That is the "finds nothing (loud, fine)" branch, made
 * the default instead of the lucky case.
 *
 * AND A CONFLICT IS NOT A TIE-BREAK. If the URL says one vendor and the
 * rendered page says another, we do not know what we are looking at, and
 * the right answer is to say so: `vendor` is null and the generic adapter
 * runs. (Until 2026-12-30 destinationPolicy() also answered `prepare_only`
 * for a vendor-less destination; ticket `fbf4c11` retired that -- an
 * unrecognised destination now answers `automate` with its own reason, and
 * the generic adapter's `uncalibrated` submit endpoint is what makes the
 * outcome an honest "ask the user whether it went through" rather than a
 * refusal.) Picking a winner here would be choosing which of two
 * contradicting signals to trust on exactly the page where trusting
 * either is unjustified.
 */

export const ATS_ADAPTERS: readonly AtsAdapter[] = [
  greenhouseAdapter,
  leverAdapter,
  ashbyAdapter,
] as const;

/** What the rendered page said about itself -- see dom-probe.ts. */
export interface DomFingerprint {
  /** Every vendor whose fingerprint selectors ALL matched. */
  matchedVendors: readonly AtsVendor[];
}

export type AtsAgreement =
  /** URL and DOM named the same vendor. The ordinary, best case. */
  | "url-and-dom"
  /** Only the DOM named one: an embedded board on an unknown host. */
  | "dom-only"
  /** Only the URL named one: the vendor's host, an unrecognised form. */
  | "url-only"
  /** They named different vendors. Identity is withheld -- see above. */
  | "conflict"
  /** Neither named one. */
  | "none";

export interface AtsResolution {
  /** The vendor's identity, for policy and apply-form resolution. */
  vendor: AtsVendor | null;
  /** The vendor whose DOM RULES may be used. Never set without a fingerprint. */
  adapterVendor: AtsVendor | null;
  /** The adapter to extract with: a vendor's, or the generic one. */
  adapter: AtsAdapter;
  agreement: AtsAgreement;
  urlVendor: AtsVendor | null;
  domVendor: AtsVendor | null;
}

/** Vendor named by the URL alone: its own host, or its query key on someone else's. */
export function vendorFromUrl(rawUrl: string): AtsVendor | null {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return null;
  }
  const host = url.hostname.toLowerCase();
  for (const adapter of ATS_ADAPTERS) {
    if (adapter.vendor === null) continue;
    if (adapter.hostPatterns.some((pattern) => pattern.test(host))) return adapter.vendor;
  }
  for (const adapter of ATS_ADAPTERS) {
    if (adapter.vendor === null) continue;
    for (const key of adapter.urlQueryKeys ?? []) {
      if (url.searchParams.has(key)) return adapter.vendor;
    }
  }
  return null;
}

/**
 * The DOM's answer. More than one vendor matching is itself a conflict --
 * two vendors' fingerprints on one page means at least one of them is
 * matching something it does not understand.
 */
export function vendorFromFingerprint(fingerprint: DomFingerprint): AtsVendor | null {
  return fingerprint.matchedVendors.length === 1 ? fingerprint.matchedVendors[0] : null;
}

export function atsAdapterFor(vendor: AtsVendor | null): AtsAdapter {
  if (vendor === null) return genericAdapter;
  const found = ATS_ADAPTERS.find((adapter) => adapter.vendor === vendor);
  // Unreachable while AtsVendor and ATS_ADAPTERS agree; a loud throw
  // rather than a silent generic fallback, because a vendor with no
  // adapter would otherwise extract as if it had never been recognised.
  if (!found) throw new Error(`no ApplyBot ATS adapter for vendor ${JSON.stringify(vendor)}`);
  return found;
}

export function resolveAts(rawUrl: string, fingerprint: DomFingerprint): AtsResolution {
  const urlVendor = vendorFromUrl(rawUrl);
  const domVendor = vendorFromFingerprint(fingerprint);

  if (urlVendor !== null && domVendor !== null && urlVendor !== domVendor) {
    return {
      vendor: null,
      adapterVendor: null,
      adapter: genericAdapter,
      agreement: "conflict",
      urlVendor,
      domVendor,
    };
  }
  // More than one fingerprint matched: vendorFromFingerprint already
  // withheld an answer, but the page is still contradicting itself, so
  // this is a conflict rather than a plain "url-only".
  if (fingerprint.matchedVendors.length > 1) {
    return {
      vendor: null,
      adapterVendor: null,
      adapter: genericAdapter,
      agreement: "conflict",
      urlVendor,
      domVendor,
    };
  }

  const vendor = domVendor ?? urlVendor;
  const agreement: AtsAgreement =
    domVendor !== null && urlVendor !== null
      ? "url-and-dom"
      : domVendor !== null
        ? "dom-only"
        : urlVendor !== null
          ? "url-only"
          : "none";

  return {
    vendor,
    adapterVendor: domVendor,
    adapter: atsAdapterFor(domVendor),
    agreement,
    urlVendor,
    domVendor,
  };
}
