import { describe, expect, it } from "vitest";
import { ashbyAdapter } from "../src/applybot/ats/adapters/ashby.js";
import { genericAdapter } from "../src/applybot/ats/adapters/generic.js";
import { greenhouseAdapter } from "../src/applybot/ats/adapters/greenhouse.js";
import { leverAdapter } from "../src/applybot/ats/adapters/lever.js";
import { resolveApplyForm } from "../src/applybot/ats/apply-form.js";
import type { RawControlRecord } from "../src/applybot/ats/dom-probe.js";
import { destinationPolicy } from "../src/applybot/ats/policy.js";
import type { AtsAdapter } from "../src/applybot/ats/types.js";
import {
  ATS_ADAPTERS,
  atsAdapterFor,
  resolveAts,
  vendorFromUrl,
} from "../src/applybot/ats/vendor.js";
import {
  type ControlFingerprint,
  type ControlHandle,
  type ControlHandleMember,
  ControlUniquenessError,
  MIN_FORM_CONTROLS,
  assertUniqueHandles,
  buildInventory,
  formPresent,
  groupControlRecords,
  isFieldRecord,
  labelMarksRequired,
} from "../src/applybot/fields/inventory.js";

// --------------------------------------------------------------------------
// Ticket 4a812f0 (ApplyBot epic 7dfa30b child #4), the PURE half:
// everything layer 1 and layer 2 decide without a browser. The browser
// half -- the same rules against the three captured vendor forms and the
// duplicate-id page -- is test/applybot-field-inventory.test.ts.
//
// Split that way on purpose. Every rule here is a decision the design
// argues for, and a decision is cheapest to pin as a plain function over
// plain records: a mutation of one line fails one named test in two
// seconds rather than needing a Chromium launch to find out.
// --------------------------------------------------------------------------

function record(overrides: Partial<RawControlRecord> = {}): RawControlRecord {
  return {
    selector: "html > body:nth-child(2) > input:nth-child(1)",
    tag: "input",
    type: "text",
    role: null,
    domId: null,
    domName: null,
    autocomplete: null,
    requiredAttr: false,
    disabled: false,
    styleHidden: false,
    ariaHidden: false,
    duplicateDomId: false,
    checked: false,
    optionValue: null,
    optionLabel: "",
    maxLength: null,
    accept: null,
    multiple: false,
    formSelector: "html > body:nth-child(2) > form:nth-child(1)",
    selectOptions: null,
    accessibleName: null,
    fetchedOptions: false,
    ...overrides,
  };
}

function member(
  selector: string,
  overrides: Partial<ControlFingerprint> = {},
): ControlHandleMember {
  return {
    selector,
    optionValue: null,
    fingerprint: {
      tag: "input",
      type: "text",
      domId: null,
      domName: null,
      optionValue: null,
      ...overrides,
    },
  };
}

describe("ApplyBot vendor resolution: URL names the vendor, the DOM licenses the adapter", () => {
  it("recognises each vendor's own host", () => {
    expect(vendorFromUrl("https://job-boards.greenhouse.io/exampleco/jobs/123")).toBe("greenhouse");
    expect(vendorFromUrl("https://boards.greenhouse.io/exampleco/jobs/123")).toBe("greenhouse");
    expect(vendorFromUrl("https://jobs.lever.co/exampleco/abc-123")).toBe("lever");
    expect(vendorFromUrl("https://jobs.eu.lever.co/exampleco/abc-123")).toBe("lever");
    expect(vendorFromUrl("https://jobs.ashbyhq.com/exampleco/uuid")).toBe("ashby");
  });

  it("recognises an EMBEDDED board by its query key, on the employer's own host", () => {
    // The whole reason the URL rule is not just a host list: the page is
    // databricks.com, the form and the submit are Greenhouse's.
    expect(vendorFromUrl("https://www.exampleco.com/careers?gh_jid=6231864004")).toBe("greenhouse");
  });

  it("names no vendor for an unrecognised host, or for a string that is not a URL", () => {
    expect(vendorFromUrl("https://careers.exampleco.com/apply/123")).toBeNull();
    expect(vendorFromUrl("not a url")).toBeNull();
  });

  it("a greenhouse-lookalike hostname is NOT greenhouse", () => {
    // The host patterns are anchored; `notgreenhouse.io` and
    // `greenhouse.io.evil.test` must both miss.
    expect(vendorFromUrl("https://notgreenhouse.io/jobs/1")).toBeNull();
    expect(vendorFromUrl("https://greenhouse.io.evil.test/jobs/1")).toBeNull();
  });

  it("URL and DOM agreeing is the ordinary case, and licenses the vendor adapter", () => {
    const resolved = resolveAts("https://jobs.lever.co/exampleco/abc", {
      matchedVendors: ["lever"],
    });
    expect(resolved.vendor).toBe("lever");
    expect(resolved.adapterVendor).toBe("lever");
    expect(resolved.adapter).toBe(leverAdapter);
    expect(resolved.agreement).toBe("url-and-dom");
  });

  it("DOM alone is enough: an embedded board on an unknown host still gets its adapter", () => {
    const resolved = resolveAts("https://careers.exampleco.com/roles/staff-engineer", {
      matchedVendors: ["greenhouse"],
    });
    expect(resolved.vendor).toBe("greenhouse");
    expect(resolved.adapterVendor).toBe("greenhouse");
    expect(resolved.agreement).toBe("dom-only");
  });

  it("URL alone names the vendor but does NOT license its DOM rules", () => {
    // Design §3.1's silent-drift failure: the vendor redesigned, the
    // fingerprint no longer matches, and pointing stale selectors at the
    // new page is how an adapter "finds the wrong element (silent, bad)".
    // Identity survives, because policy and apply-URL resolution still
    // need it; the extraction falls back to the generic path.
    const resolved = resolveAts("https://jobs.ashbyhq.com/exampleco/uuid", {
      matchedVendors: [],
    });
    expect(resolved.vendor).toBe("ashby");
    expect(resolved.adapterVendor).toBeNull();
    expect(resolved.adapter).toBe(genericAdapter);
    expect(resolved.agreement).toBe("url-only");
  });

  it("a CONFLICT withholds identity rather than picking a winner", () => {
    const resolved = resolveAts("https://jobs.lever.co/exampleco/abc", {
      matchedVendors: ["greenhouse"],
    });
    expect(resolved.agreement).toBe("conflict");
    expect(resolved.vendor).toBeNull();
    expect(resolved.adapterVendor).toBeNull();
    expect(resolved.adapter).toBe(genericAdapter);
    // The evidence is kept, so an operator can see what disagreed.
    expect(resolved.urlVendor).toBe("lever");
    expect(resolved.domVendor).toBe("greenhouse");
  });

  it("two vendors fingerprinting one page is also a conflict", () => {
    const resolved = resolveAts("https://careers.exampleco.com/x", {
      matchedVendors: ["greenhouse", "ashby"],
    });
    expect(resolved.agreement).toBe("conflict");
    expect(resolved.vendor).toBeNull();
    expect(resolved.adapter).toBe(genericAdapter);
  });

  it("nothing matching is the generic path, not an error", () => {
    const resolved = resolveAts("https://careers.exampleco.com/x", { matchedVendors: [] });
    expect(resolved.agreement).toBe("none");
    expect(resolved.vendor).toBeNull();
    expect(resolved.adapter).toBe(genericAdapter);
  });

  it("the generic adapter can never be selected by matching", () => {
    // It has no host patterns and no fingerprint selectors, so it is only
    // ever reached as the fallback -- a page cannot claim to BE generic.
    expect(genericAdapter.hostPatterns).toHaveLength(0);
    expect(genericAdapter.fingerprintSelectors).toHaveLength(0);
    expect(ATS_ADAPTERS).not.toContain(genericAdapter);
    expect(atsAdapterFor(null)).toBe(genericAdapter);
  });
});

describe("ApplyBot apply-form resolution", () => {
  it("a rendered form wins over everything, whatever the URL looks like", () => {
    expect(
      resolveApplyForm({
        postingUrl: "https://jobs.lever.co/exampleco/abc",
        vendor: "lever",
        formPresent: true,
        applyLinkHref: "/exampleco/abc/apply",
      }),
    ).toEqual({ kind: "already-here" });
  });

  it("prefers the vendor's OWN apply link over a path we construct", () => {
    const resolved = resolveApplyForm({
      postingUrl: "https://jobs.lever.co/exampleco/abc",
      vendor: "lever",
      formPresent: false,
      applyLinkHref: "/exampleco/abc/apply",
    });
    expect(resolved).toEqual({
      kind: "navigate",
      url: "https://jobs.lever.co/exampleco/abc/apply",
      source: "apply-link",
    });
  });

  it("falls back to the vendor's path suffix when the page offers no link", () => {
    expect(
      resolveApplyForm({
        postingUrl: "https://jobs.ashbyhq.com/exampleco/uuid",
        vendor: "ashby",
        formPresent: false,
      }),
    ).toEqual({
      kind: "navigate",
      url: "https://jobs.ashbyhq.com/exampleco/uuid/application",
      source: "vendor-path",
    });
  });

  it("never navigates to a non-http apply link", () => {
    const resolved = resolveApplyForm({
      postingUrl: "https://jobs.lever.co/exampleco/abc",
      vendor: "lever",
      formPresent: false,
      applyLinkHref: "javascript:openApplyModal()",
    });
    // Falls through to the vendor path rather than accepting the scheme.
    expect(resolved).toEqual({
      kind: "navigate",
      url: "https://jobs.lever.co/exampleco/abc/apply",
      source: "vendor-path",
    });
  });

  it("already at the apply URL with no form rendered FAILS CLEARLY", () => {
    // Believing the URL over the DOM here would loop: navigate to the
    // page we are already on, find no form again.
    const resolved = resolveApplyForm({
      postingUrl: "https://jobs.lever.co/exampleco/abc/apply",
      vendor: "lever",
      formPresent: false,
    });
    expect(resolved.kind).toBe("not-found");
    expect(resolved.kind === "not-found" && resolved.reason).toContain("apply URL");
  });

  it("Greenhouse's form is the posting page, so no form means not-found, never a guess", () => {
    const resolved = resolveApplyForm({
      postingUrl: "https://job-boards.greenhouse.io/exampleco/jobs/1",
      vendor: "greenhouse",
      formPresent: false,
    });
    expect(resolved.kind).toBe("not-found");
  });

  it("an unrecognised destination with no form fails clearly instead of inventing a URL", () => {
    // This is the ticket's "no stored snapshot" case, and the answer the
    // ticket licenses: `application_postings` stores no URL of any kind
    // (only description/location/pay_type/commitment), so a tracker-
    // imported or hand-typed application has exactly `job_url` and the
    // rendered page to go on -- the same two inputs a live-search one has.
    const resolved = resolveApplyForm({
      postingUrl: "https://careers.exampleco.com/about-us",
      vendor: null,
      formPresent: false,
    });
    expect(resolved.kind).toBe("not-found");
    expect(resolved.kind === "not-found" && resolved.reason).toContain(
      "does not recognise the application system",
    );
  });
});

// ==========================================================================
// THE TABLE AFTER NICOLE'S REVERSAL (ticket `fbf4c11`, 2026-12-30).
//
// What this file asserted until 2026-12-30 was the OPPOSITE of everything
// below: every vendor `prepare_only`, `AUTOMATE_ALLOWLIST` empty, and
// "nothing reaches automate" pinned across a five-URL x four-vendor grid.
// That was ticket 4d41276's output, and Nicole reversed the posture it
// encoded -- "I know it's a little risky, but I still want them to apply
// and fill stuff out for me ... if they've selected that I want it to
// submit, I'm hoping that it could still submit." The risk is disclosed on
// the preferences page now instead of being decided here.
//
// WHAT STAYS, and is pinned below exactly as hard as it was before: `never`
// for USAJOBS (login wall, §6.4), for anything we cannot parse, and for
// anything that is not an http(s) page. Those were never in question.
// ==========================================================================

describe("ApplyBot destination policy: the table after fbf4c11 reversed the prepare-only posture", () => {
  it("returns automate for every vendor we have an adapter for", () => {
    for (const adapter of ATS_ADAPTERS) {
      const decision = destinationPolicy("https://example.test/jobs/1", adapter.vendor);
      expect(decision.policy, String(adapter.vendor)).toBe("automate");
    }
  });

  // Pinned BY VALUE, by NAME, for each of the three vendors -- not inferred
  // from "not prepare_only", and not relying solely on ATS_ADAPTERS
  // happening to list exactly these three. If a future change ever makes
  // one of these `prepare_only` or `never` without a deliberate edit to
  // this file, this is the test that fails -- which is the direction that
  // matters now, because re-adding a blanket `prepare_only` row would be
  // overturning Nicole's decision rather than restoring a default.
  it("Greenhouse is automate", () => {
    expect(
      destinationPolicy("https://job-boards.greenhouse.io/exampleco/jobs/1", "greenhouse").policy,
    ).toBe("automate");
  });

  it("Lever is automate", () => {
    expect(destinationPolicy("https://jobs.lever.co/exampleco/abc", "lever").policy).toBe(
      "automate",
    );
  });

  it("Ashby is automate", () => {
    expect(destinationPolicy("https://jobs.ashbyhq.com/exampleco/uuid", "ashby").policy).toBe(
      "automate",
    );
  });

  it("USAJOBS is never", () => {
    expect(destinationPolicy("https://www.usajobs.gov/job/1", null).policy).toBe("never");
  });

  it("returns automate, with its OWN reason, for a destination with no adapter", () => {
    const decision = destinationPolicy("https://careers.exampleco.com/apply", null);
    expect(decision.policy).toBe("automate");
    expect(decision.reason).toContain("does not recognise");
    // The reason is a sentence the dashboard shows verbatim, so it has to
    // say the consequence an unrecognised system actually has: the generic
    // adapter's submit endpoint is `uncalibrated`, so §5.4's positive
    // verdict is unreachable there and the job ends by ASKING.
    expect(decision.reason).toContain("asks you");
  });

  it("USAJOBS is never, including on a subdomain", () => {
    expect(destinationPolicy("https://www.usajobs.gov/job/1", null).policy).toBe("never");
    expect(destinationPolicy("https://usajobs.gov/job/1", null).policy).toBe("never");
  });

  it("a host that merely ENDS with the never-suffix's letters is not matched", () => {
    expect(destinationPolicy("https://notusajobs.gov/job/1", null).policy).toBe("automate");
  });

  it("a URL we cannot parse is never, not automate", () => {
    expect(destinationPolicy("careers.exampleco.com/apply", null).policy).toBe("never");
  });

  it("a non-http(s) destination is never -- `about:blank` PARSES, and is not a job posting", () => {
    expect(destinationPolicy("about:blank", null).policy).toBe("never");
    expect(destinationPolicy("file:///etc/passwd", null).policy).toBe("never");
  });

  // ------------------------------------------------------------------
  // THE REPLACEMENT FOR THE OLD "nothing reaches automate" GRID. Same
  // shape, opposite assertion, plus the part of the old grid that was
  // never in question.
  // ------------------------------------------------------------------
  it("every real destination reaches automate, and USAJOBS still reaches none of it", () => {
    const automatable = [
      "https://job-boards.greenhouse.io/exampleco/jobs/1",
      "https://jobs.lever.co/exampleco/abc",
      "https://jobs.ashbyhq.com/exampleco/uuid",
      "https://careers.exampleco.com/apply",
    ];
    const vendors = [...ATS_ADAPTERS.map((adapter) => adapter.vendor), null];
    for (const url of automatable) {
      for (const vendor of vendors) {
        expect(destinationPolicy(url, vendor).policy, `${url} / ${vendor}`).toBe("automate");
      }
    }
    // The refusal is a property of the HOST, not of the vendor guess: a
    // USAJOBS URL is `never` even if resolution claimed it was Greenhouse.
    for (const vendor of vendors) {
      expect(
        destinationPolicy("https://www.usajobs.gov/job/1", vendor).policy,
        String(vendor),
      ).toBe("never");
    }
  });

  it("NOTHING in the shipped table answers prepare_only any more", () => {
    // The acceptance-criterion tripwire. `prepare_only` stays in the TYPE
    // (rows written before 2026-12-30 carry it, and §6.3's record still
    // names which `prepare_only` applied) -- but what prepares a job only
    // is the user's own `prep_only` setting, never this table. If a future
    // edit re-introduces a blanket row here, this fails rather than
    // silently restoring the posture Nicole reversed.
    const urls = [
      "https://job-boards.greenhouse.io/exampleco/jobs/1",
      "https://jobs.lever.co/exampleco/abc",
      "https://jobs.ashbyhq.com/exampleco/uuid",
      "https://careers.exampleco.com/apply",
      "https://notusajobs.gov/job/1",
      "https://www.usajobs.gov/job/1",
      "about:blank",
      "careers.exampleco.com/apply",
    ];
    const vendors = [...ATS_ADAPTERS.map((adapter) => adapter.vendor), null];
    for (const url of urls) {
      for (const vendor of vendors) {
        expect(destinationPolicy(url, vendor).policy, `${url} / ${vendor}`).not.toBe(
          "prepare_only",
        );
      }
    }
  });
});

describe("ApplyBot adapters declare a submit endpoint, or declare that they cannot (§5.4 condition 1)", () => {
  const all: AtsAdapter[] = [...ATS_ADAPTERS, genericAdapter];

  it("every adapter says which, by name -- there is no missing-matcher state", () => {
    for (const adapter of all) {
      expect(["declared", "uncalibrated"], String(adapter.vendor)).toContain(adapter.submit.kind);
      if (adapter.submit.kind === "uncalibrated") {
        expect(adapter.submit.reason.length, String(adapter.vendor)).toBeGreaterThan(20);
      } else {
        expect(adapter.submit.derivedFrom.length, String(adapter.vendor)).toBeGreaterThan(20);
      }
    }
  });

  it("Greenhouse and Ashby are UNCALIBRATED, because their submits go out from JavaScript", () => {
    // Declaring a guess would be worse than declaring nothing: §5.4's
    // false positive is a silently lost application, its false negative
    // only a needs_human.
    expect(greenhouseAdapter.submit.kind).toBe("uncalibrated");
    expect(ashbyAdapter.submit.kind).toBe("uncalibrated");
    expect(genericAdapter.submit.kind).toBe("uncalibrated");
  });

  it("Lever's matcher accepts its own apply POST and rejects everything else on the origin", () => {
    expect(leverAdapter.submit.kind).toBe("declared");
    if (leverAdapter.submit.kind !== "declared") return;
    const { matcher } = leverAdapter.submit;
    expect(matcher.method).toBe("POST");

    const matches = (raw: string) => {
      const url = new URL(raw);
      return matcher.originPattern.test(url.origin) && matcher.pathPattern.test(url.pathname);
    };
    expect(matches("https://jobs.lever.co/exampleco/abc-123/apply")).toBe(true);
    expect(matches("https://jobs.eu.lever.co/exampleco/abc-123/apply")).toBe(true);
    // Telemetry, a draft autosave and an analytics beacon all live on the
    // same origin and all return 2xx. §5.4 condition 1 exists to reject
    // exactly these.
    expect(matches("https://jobs.lever.co/exampleco/abc-123")).toBe(false);
    expect(matches("https://jobs.lever.co/api/events")).toBe(false);
    expect(matches("https://jobs.lever.co/exampleco/abc-123/apply/autosave")).toBe(false);
    // The origin in the pattern is the ATS's, not the page's.
    expect(matches("https://careers.exampleco.com/exampleco/abc-123/apply")).toBe(false);
  });

  it("Lever's confirmation URL pattern accepts its thanks page and nothing else", () => {
    if (leverAdapter.submit.kind !== "declared") throw new Error("expected a declared matcher");
    const pattern = leverAdapter.submit.matcher.confirmationUrlPattern;
    expect(pattern).toBeDefined();
    if (!pattern) return;
    expect(pattern.test("https://jobs.lever.co/exampleco/abc-123/thanks")).toBe(true);
    // §5.4 condition 2: a redirect to an ERROR page must stay unknown.
    expect(pattern.test("https://jobs.lever.co/exampleco/abc-123/error")).toBe(false);
    expect(pattern.test("https://evil.test/exampleco/abc-123/thanks")).toBe(false);
  });
});

describe("ApplyBot inventory: which elements are fields", () => {
  it("drops Greenhouse's aria-hidden required decoys", () => {
    expect(isFieldRecord(record({ ariaHidden: true, requiredAttr: true }))).toBe(false);
  });

  it("drops disabled controls, hidden inputs and buttons", () => {
    expect(isFieldRecord(record({ disabled: true }))).toBe(false);
    expect(isFieldRecord(record({ type: "hidden", domName: "accountId" }))).toBe(false);
    expect(isFieldRecord(record({ type: "submit" }))).toBe(false);
    expect(isFieldRecord(record({ type: "button" }))).toBe(false);
  });

  it("drops a display:none control", () => {
    expect(isFieldRecord(record({ styleHidden: true }))).toBe(false);
  });

  it("KEEPS a bot check even though it is hidden -- design §6.3 wants it refused by name", () => {
    expect(
      isFieldRecord(
        record({ tag: "textarea", type: null, styleHidden: true, domName: "g-recaptcha-response" }),
      ),
    ).toBe(true);
    expect(isFieldRecord(record({ type: "hidden", domName: "h-captcha-response" }))).toBe(true);
  });

  it("keeps a visually-hidden file input: that is how both Greenhouse and Ashby ship the resume", () => {
    expect(isFieldRecord(record({ type: "file", domId: "resume" }))).toBe(true);
  });
});

describe("ApplyBot inventory: grouping", () => {
  it("radios sharing a name in one form are ONE control with one option each", () => {
    const groups = groupControlRecords([
      record({
        selector: "a",
        type: "radio",
        domName: "work_auth",
        optionValue: "Yes",
        optionLabel: "Yes",
      }),
      record({
        selector: "b",
        type: "radio",
        domName: "work_auth",
        optionValue: "No",
        optionLabel: "No",
      }),
    ]);
    expect(groups).toHaveLength(1);
    expect(groups[0].kind).toBe("radio_group");
    expect(groups[0].members).toHaveLength(2);
  });

  it("radios sharing a name in DIFFERENT forms are different controls", () => {
    const groups = groupControlRecords([
      record({ selector: "a", type: "radio", domName: "relocate", formSelector: "form-1" }),
      record({ selector: "b", type: "radio", domName: "relocate", formSelector: "form-2" }),
    ]);
    expect(groups).toHaveLength(2);
  });

  it("a text input sharing a name with a checkbox group is NOT folded into it", () => {
    // Lever's pronouns card, measured: nine checkboxes named `pronouns`
    // plus a text box named `pronouns` for a custom value.
    const groups = groupControlRecords([
      record({ selector: "a", type: "checkbox", domName: "pronouns", optionLabel: "He/him" }),
      record({ selector: "b", type: "checkbox", domName: "pronouns", optionLabel: "She/her" }),
      record({ selector: "c", type: "text", domName: "pronouns" }),
    ]);
    expect(groups).toHaveLength(2);
    expect(groups[0].kind).toBe("multi_select");
    expect(groups[0].members).toHaveLength(2);
    expect(groups[1].kind).toBe("text");
  });

  it("a radio and a checkbox sharing a name in one form stay two controls", () => {
    // Both sides are groupable, so this is the only collision the TYPE
    // component of the grouping key actually prevents. Merging them makes
    // one control whose members are operated two incompatible ways:
    // radio members are mutually exclusive, checkbox members are not.
    const groups = groupControlRecords([
      record({ selector: "a", type: "radio", domName: "contact" }),
      record({ selector: "b", type: "checkbox", domName: "contact" }),
    ]);
    expect(groups).toHaveLength(2);
    expect(groups.map((group) => group.kind)).toEqual(["radio_group", "checkbox"]);
  });

  it("a LONE radio is still a radio group; a lone checkbox is a checkbox", () => {
    expect(groupControlRecords([record({ type: "radio", domName: "x" })])[0].kind).toBe(
      "radio_group",
    );
    expect(groupControlRecords([record({ type: "checkbox", domName: "x" })])[0].kind).toBe(
      "checkbox",
    );
  });

  it("two bot-check fields never group with each other", () => {
    const groups = groupControlRecords([
      record({ selector: "a", type: "checkbox", domName: "captcha" }),
      record({ selector: "b", type: "checkbox", domName: "captcha" }),
    ]);
    expect(groups).toHaveLength(2);
    expect(groups[0].kind).toBe("bot_check");
  });
});

describe("ApplyBot inventory: requiredness", () => {
  it("reads the attribute, and Lever's label marker when there is no attribute", () => {
    expect(labelMarksRequired("Full name ✱")).toBe(true);
    expect(labelMarksRequired("Email *")).toBe(true);
    expect(labelMarksRequired("Phone")).toBe(false);
  });

  it("a bare asterisk INSIDE question text does not mean required", () => {
    // "Rate your skill (1-5*)" style prose. Only a trailing marker counts
    // for `*`; the heavy asterisk is a dedicated glyph and counts anywhere.
    expect(labelMarksRequired("Have you read our *terms* document?")).toBe(false);
  });

  it("one required member makes the whole group required", () => {
    const groups = groupControlRecords([
      record({ selector: "a", type: "radio", domName: "q", requiredAttr: false }),
      record({ selector: "b", type: "radio", domName: "q", requiredAttr: true }),
    ]);
    const { inventory } = buildInventory(groups, ["Pick one"], null);
    expect(inventory.controls[0].required).toBe(true);
  });
});

describe("ApplyBot inventory: is the apply form on this page at all", () => {
  const probe = { matchedVendors: [], rootMatched: true, applyLinkHref: null, fieldCount: 0 };

  it("pins MIN_FORM_CONTROLS at exactly two, with literals rather than the constant", () => {
    // A symbolic assertion (`fieldCount: MIN_FORM_CONTROLS`) cannot pin
    // the constant -- it moves with it. Literals can. The bar matters in
    // both directions: at 1 a posting page with a newsletter box reads as
    // an application form and ApplyBot starts filling a mailing list; at
    // 3 a genuinely short apply form (name, email, resume is already 3,
    // but name + resume is 2) reads as "no form here" and the job stops
    // with nothing to show.
    expect(MIN_FORM_CONTROLS).toBe(2);
    expect(formPresent({ ...probe, fieldCount: 0 })).toBe(false);
    expect(formPresent({ ...probe, fieldCount: 1 })).toBe(false);
    expect(formPresent({ ...probe, fieldCount: 2 })).toBe(true);
    expect(formPresent({ ...probe, fieldCount: 26 })).toBe(true);
  });

  it("answers from the CONTROLS, not from whether a form root matched", () => {
    // Ashby's real apply form has no <form> element, so `rootMatched`
    // false has to be compatible with "the form is right here".
    expect(formPresent({ ...probe, rootMatched: false, fieldCount: 17 })).toBe(true);
    expect(formPresent({ ...probe, rootMatched: true, fieldCount: 1 })).toBe(false);
  });
});

describe("ApplyBot inventory: controlId is the extractor's, and uniqueness is asserted", () => {
  it("two controls with the SAME page id get different controlIds", () => {
    const groups = groupControlRecords([
      record({
        selector: "sel-a",
        domId: "email",
        domName: "applicant_email",
        duplicateDomId: true,
      }),
      record({
        selector: "sel-b",
        domId: "email",
        domName: "emergency_email",
        duplicateDomId: true,
      }),
    ]);
    const { inventory, handles } = buildInventory(
      groups,
      ["Email", "Emergency contact email"],
      null,
    );
    const ids = inventory.controls.map((control) => control.controlId);
    expect(new Set(ids).size).toBe(2);
    // The page's id survives AS DATA on both.
    expect(inventory.controls.map((control) => control.domId)).toEqual(["email", "email"]);
    // And the two handles address different elements.
    expect(handles.get(ids[0])?.members[0].selector).toBe("sel-a");
    expect(handles.get(ids[1])?.members[0].selector).toBe("sel-b");
  });

  it("no controlId is ever derived from the page's id or name", () => {
    const groups = groupControlRecords([record({ domId: "email", domName: "applicant_email" })]);
    const { inventory } = buildInventory(groups, ["Email"], null);
    expect(inventory.controls[0].controlId).not.toContain("email");
    expect(inventory.controls[0].controlId).toBe("ctl-1");
  });

  it("two handles resolving to one element is a hard failure", () => {
    const handles = new Map<string, ControlHandle>([
      ["ctl-1", { controlId: "ctl-1", members: [member("same")] }],
      ["ctl-2", { controlId: "ctl-2", members: [member("same")] }],
    ]);
    expect(() => assertUniqueHandles(handles)).toThrow(ControlUniquenessError);
    expect(() => assertUniqueHandles(handles)).toThrow(/same element/);
  });

  it("a handle with no selector, or no members at all, is a hard failure", () => {
    expect(() =>
      assertUniqueHandles(new Map([["ctl-1", { controlId: "ctl-1", members: [member("")] }]])),
    ).toThrow(ControlUniquenessError);
    expect(() =>
      assertUniqueHandles(new Map([["ctl-1", { controlId: "ctl-1", members: [] }]])),
    ).toThrow(/no element to address/);
  });

  it("buildInventory refuses a label list that does not match the groups", () => {
    const groups = groupControlRecords([record({}), record({ selector: "b" })]);
    expect(() => buildInventory(groups, ["only one"], null)).toThrow(ControlUniquenessError);
  });
});
