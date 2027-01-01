/**
 * ApplyBot layer 1 and layer 2's vocabulary: which ATS a page belongs to,
 * where its apply form is, how to read its controls, and what its submit
 * request looks like (design docs/applybot-form-filling.md §3, §5.4, §7.3).
 *
 * Ticket 4a812f0, child #4 of epic 7dfa30b. Nothing in this directory
 * fills or submits anything: it READS. #5 owns `fill`, #8 owns `submit`,
 * and the one thing this directory says about submitting is what a submit
 * request would LOOK like, so #8 can recognise one.
 */

/** The three vendors this ticket ships adapters for (design §11.2). */
export type AtsVendor = "greenhouse" | "lever" | "ashby";

export const ATS_VENDORS: readonly AtsVendor[] = ["greenhouse", "lever", "ashby"] as const;

/**
 * Where an adapter says the label text lives, as SELECTORS rather than as
 * code. The extractor owns the resolution ladder (fields/inventory.ts);
 * an adapter only contributes the vendor-specific rungs. That split is
 * deliberate: a vendor rule that can run arbitrary logic over the page is
 * the "confident and silent" failure §3.1 names as this layer's primary
 * risk, and a selector cannot be confidently wrong about meaning -- only
 * about location, which the ladder's guard below catches.
 */
export interface AtsDomRules {
  /**
   * The apply form's root, most specific first. The first selector that
   * matches scopes the whole extraction; none matching falls back to
   * `document`, which is what Ashby needs -- its form has no <form>
   * element at all (measured on the committed fixture).
   */
  formRootSelectors: readonly string[];
  /**
   * The element wrapping ONE logical field: its label and its control(s).
   * Used only when that wrapper contains exactly one control group, so a
   * wrapper that turns out to hold two fields cannot label both of them
   * with the first one's text.
   */
  fieldWrapperSelector?: string;
  /** Within a wrapper, the element whose visible text is the field label. */
  fieldLabelSelector?: string;
  /**
   * Controls that are page furniture rather than form fields: a widget's
   * own search box, a framework's hidden validation decoy. Dropping a
   * real field here makes it invisible to every later layer, so each
   * entry carries its reason in a comment at the adapter.
   */
  excludeSelectors?: readonly string[];
  /**
   * Controls whose value CANNOT BE TYPED, because the widget fetches its
   * own list as you type and throws away anything that was not chosen from
   * it (ticket `20576dc`).
   *
   * THIS IS A VENDOR-SPECIFIC SIGNAL AND IS LABELLED AS ONE. It is not a
   * general rule in disguise: the measured widget -- Lever's "Current
   * location" -- carries NO accessible signal at all. Its visible box is
   * `<input type="text" class="location-input" maxlength="100"
   * name="location">` with no `role`, no `aria-autocomplete`, no
   * `aria-expanded`, no `aria-owns`/`aria-controls`, no `list` and no
   * `autocomplete` (measured on the live page, 2026-12-31).
   *
   * `required` IS POSTING-SPECIFIC and the absence of it above must not be
   * read as part of that list: the posting measured carried none, while
   * the committed capture
   * (`test/fixtures/applybot-forms/forms/lever.html`) carries
   * `required=""` on the same input. So whether step 9's validity sweep
   * would catch an empty location depends on the posting, and the
   * read-back in step 8 is the only guard that holds either way. (Minor 3
   * of this ticket's `fable` review, which caught the earlier comment
   * stating this as a property of the widget.) So
   * `classifyKind`'s one general signal, `role="combobox"`, cannot fire,
   * and there is nothing else general to fire on. A heuristic over
   * "a text box with a dropdown-ish sibling" would be a guess whose false
   * positives turn working text fields into questions, which is a
   * regression paid for by every user on every vendor.
   *
   * What IS general is the mechanism: any adapter may declare its own, and
   * nothing outside this list is affected. Lever is currently the only
   * vendor that declares one -- see ./adapters/lever.ts for the selectors
   * and the evidence behind each.
   */
  fetchedOptionControls?: readonly FetchedOptionControlRule[];
}

/**
 * One widget whose options exist only after it has been typed into.
 *
 * EVERY SELECTOR HERE IS A PROMISE ABOUT A REAL PAGE, so each one carries
 * its evidence at the adapter that declares it rather than here.
 */
export interface FetchedOptionControlRule {
  /** The visible text box the user types into. */
  controlSelector: string;
  /** One rendered option, once the widget has fetched a list. */
  optionSelector: string;
  /**
   * Rendered when the widget fetched a list and it came back EMPTY.
   * Without this, "no options yet" and "no such place" are the same
   * observation, and the second must be an ask rather than a wait.
   */
  noResultsSelector?: string;
  /**
   * Rendered while the widget's own fetch is still in flight.
   *
   * REMOVED 2027-01-01 (minor 1 of this ticket's `fable` review): it was
   * declared and never read, which is the "adding a field is not a free
   * convenience" problem this file's own §3 commentary warns about -- a
   * reader would reasonably assume the wait loop consults it, and it did
   * not. The loading element is still documented in prose at the adapter,
   * where it describes the widget without pretending to be wired up.
   */
}

/**
 * §5.4 condition 1's matcher. NOT "URL + origin": a vendor that submits
 * through a shared endpoint needs a body predicate to tell the submit
 * from everything else on the same URL.
 *
 * The origin is the ATS's, not the page's -- on an embedded board the
 * page is the employer's and the POST still goes to the vendor.
 */
export interface SubmitMatcher {
  method: "POST";
  /** Matched against the request's origin (scheme + host). */
  originPattern: RegExp;
  /** Matched against the request URL's pathname. */
  pathPattern: RegExp;
  /** When present, the request body must match too (§5.4's GraphQL case). */
  bodyPattern?: RegExp;
  /**
   * §5.4 condition 2: a 3xx counts only when its `Location` matches this.
   * Absent means no redirect is ever evidence for this vendor.
   */
  confirmationUrlPattern?: RegExp;
  /** §5.4 condition 3's positive assertion, where the vendor has one. */
  confirmationSelector?: string;
}

/**
 * What the adapter declares about its submit request -- and the reason
 * this is a UNION rather than an optional field.
 *
 * §5.4: "A vendor with no declared matcher can never reach the positive
 * verdict, which is the correct default for a vendor we have not
 * studied." An optional `matcher?: SubmitMatcher` makes "we have not
 * studied this vendor" and "someone forgot" the same value. They are not
 * the same thing: the first is a calibration state with a known exit
 * (one deliberate real application, §5.4's observation record), the
 * second is a bug. So an adapter must say which it is, by name.
 */
export type SubmitEndpoint =
  | { kind: "declared"; matcher: SubmitMatcher; derivedFrom: string }
  | { kind: "uncalibrated"; reason: string };

/** How the posting URL relates to the apply form's URL, per vendor. */
export type ApplyFormLocation =
  /** The posting page IS the application page (Greenhouse). */
  | { kind: "same-page" }
  /**
   * The apply form is at the posting URL plus a suffix (Lever's
   * `/apply`, Ashby's `/application`). `alreadyApplyUrl` recognises a URL
   * that is already the apply form, so resolution is idempotent.
   */
  | { kind: "path-suffix"; suffix: string; alreadyApplyUrl: RegExp };

export interface AtsAdapter {
  /** `null` is the generic adapter: no vendor knowledge at all (§3.1's secondary failure mode). */
  vendor: AtsVendor | null;
  /** Hosts whose URL alone names this vendor. */
  hostPatterns: readonly RegExp[];
  /**
   * Query parameters that name this vendor on SOMEBODY ELSE'S host --
   * `?gh_jid=` on an embedded Greenhouse board. The reason URL alone is
   * not enough and the DOM fingerprint exists.
   */
  urlQueryKeys?: readonly string[];
  /**
   * Selectors that, present in the rendered DOM, identify this vendor.
   * ALL of them must match, so one renamed class degrades to "no vendor"
   * (the generic path) rather than to a half-recognised adapter.
   */
  fingerprintSelectors: readonly string[];
  applyFormLocation: ApplyFormLocation;
  /** Links on a posting page that lead to the apply form, best first. */
  applyLinkSelectors?: readonly string[];
  domRules: AtsDomRules;
  submit: SubmitEndpoint;
}
