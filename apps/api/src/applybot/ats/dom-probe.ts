import type { AtsAdapter, AtsVendor } from "./types.js";

/**
 * The only code in ApplyBot that runs INSIDE the page, and it is a
 * STRING on purpose.
 *
 * WHY A STRING AND NOT A FUNCTION. Ticket 9ca9c30 removed the `dom` lib
 * from this package's TypeScript config, deliberately and with its
 * reasoning written down in tsconfig.check.json: "`window` in a Node file
 * is a real mistake this project can make, and admitting it package-wide
 * to spare two `declare` lines in one test would stop that mistake being
 * caught." Playwright accepts a string expression and evaluates it as
 * real JS in the browser, which is what test/applybot-form-fixtures.test.ts
 * already does for its one-line DOM reads. The cost is that this file's
 * page-side source is not typechecked, and the mitigation is the shape of
 * the split below rather than a promise to be careful:
 *
 *   IN THE PAGE (untyped): reading the DOM. Attribute values, computed
 *   styles, rendered text, positional paths. Facts.
 *
 *   IN NODE (typed, unit-tested, mutated): every DECISION. Which controls
 *   are fields, how they group, what kind each one is, whether the
 *   handles are unique, what the inventory contains.
 *
 * So a mistake in the untyped half shows up as a wrong FACT, which the
 * fixture tests compare against three real forms. A mistake in the typed
 * half is caught by the compiler and by the pure tests. Nothing
 * load-bearing is both untyped and untested.
 *
 * CONFIGURATION IS INLINED AS JSON rather than passed as an argument:
 * `page.evaluate(string)` evaluates an expression and takes no argument,
 * and inlining our own adapter selectors with JSON.stringify is exact and
 * needs no serialisation contract. Nothing from the PAGE is ever inlined
 * into a script -- the data flow is strictly page -> Node.
 */

/**
 * A control element the page could NOT give a unique path for. It is
 * reported rather than dropped: a field that vanishes from the inventory
 * is a field nobody is ever asked about, and a required one makes the
 * form fail validation later with no explanation. Node turns this into a
 * loud ControlUniquenessError.
 */
export interface UnaddressableRecord {
  selector: null;
  tag: string;
}

/** One control element as the page reported it. Facts only, no judgement. */
export interface RawControlRecord {
  /** A `:nth-child` path from <html>, verified unique IN THE PAGE. */
  selector: string;
  tag: "input" | "select" | "textarea";
  /** Lowercased `type` attribute; null for select/textarea. */
  type: string | null;
  role: string | null;
  domId: string | null;
  domName: string | null;
  autocomplete: string | null;
  /** `required` attribute or `aria-required="true"`. */
  requiredAttr: boolean;
  disabled: boolean;
  /** `display:none` or `visibility:hidden` on this element or an ancestor. */
  styleHidden: boolean;
  /** `aria-hidden="true"` on this element or an ancestor. */
  ariaHidden: boolean;
  /**
   * More than one element in the document carries this `id`. The page's
   * own id is data, never identity (design §3 layer 2) -- but it is also
   * the thing `label[for]` association runs on, and a duplicated id
   * poisons that association silently, so the extractor has to know.
   */
  duplicateDomId: boolean;
  checked: boolean;
  /** `value` attribute, for a radio/checkbox option. */
  optionValue: string | null;
  /** This element's OWN visible label -- the option text in a group. */
  optionLabel: string;
  maxLength: number | null;
  accept: string | null;
  multiple: boolean;
  /** Unique path of the owning <form>, or null where there is none. */
  formSelector: string | null;
  selectOptions: { value: string; label: string }[] | null;
  /** `aria-label`, else `aria-labelledby`'s accessible text. Cross-check only. */
  accessibleName: string | null;
  /**
   * This element matched one of the adapter's `fetchedOptionControls`
   * rules: its value must be CHOSEN from a list the widget fetches, and
   * cannot be typed (ticket `20576dc`). Always present, never inferred
   * from anything about the element itself -- see that field's comment in
   * ../ats/types.ts for why there is no general signal to infer it from.
   */
  fetchedOptions: boolean;
}

export interface DomProbeResult {
  /** Vendors whose fingerprint selectors ALL matched. */
  matchedVendors: AtsVendor[];
  /** Did one of the adapter's `formRootSelectors` match? */
  rootMatched: boolean;
  /** First apply link the adapter's selectors found, if any. */
  applyLinkHref: string | null;
  records: (RawControlRecord | UnaddressableRecord)[];
}

/**
 * Page-side helpers, shared by both scripts.
 *
 * `visibleText` is design §3.1 rule 1's primary half: "the rendered,
 * innerText-style text of the associated label -- what the human actually
 * sees -- with display:none / visibility:hidden / zero-size / aria-hidden
 * subtrees excluded." A `<span style="display:none">not</span>` inside a
 * work-authorisation label is therefore invisible to BOTH identification
 * layers, which is the point: both read the question the human reads.
 *
 * `ariaText` is the other half, the cross-check: aria-hidden subtrees are
 * excluded (as the accessible-name computation excludes them) but hidden
 * ones are NOT, because content referenced by aria-labelledby is announced
 * even when it is not rendered. Where the two disagree materially,
 * fields/vocabulary.ts's `labelsMateriallyDiverge` sends the control to
 * Ask.
 */
const PAGE_HELPERS = `
  const EXCLUDED_TAGS = { SCRIPT: 1, STYLE: 1, NOSCRIPT: 1, TEMPLATE: 1 };
  function isAriaHidden(el) { return el.getAttribute('aria-hidden') === 'true'; }
  function isStyleHidden(el) {
    const cs = getComputedStyle(el);
    return cs.display === 'none' || cs.visibility === 'hidden';
  }
  function collectText(node, skipStyleHidden, out) {
    if (node.nodeType === 3) { out.push(node.nodeValue); return; }
    if (node.nodeType !== 1) return;
    if (EXCLUDED_TAGS[node.tagName]) return;
    if (isAriaHidden(node)) return;
    if (skipStyleHidden && isStyleHidden(node)) return;
    for (const child of node.childNodes) collectText(child, skipStyleHidden, out);
  }
  function squash(parts) { return parts.join(' ').replace(/\\s+/g, ' ').trim(); }
  function visibleText(el) { if (!el) return ''; const out = []; collectText(el, true, out); return squash(out); }
  function ariaText(el) { if (!el) return ''; const out = []; collectText(el, false, out); return squash(out); }
  function idsNamed(id) { return document.querySelectorAll('[id="' + CSS.escape(id) + '"]').length; }
  function labelledByText(el, visible) {
    const ref = el.getAttribute('aria-labelledby');
    if (!ref) return null;
    const parts = ref.split(/\\s+/).filter(Boolean)
      .map(function (id) { return document.getElementById(id); })
      .filter(Boolean)
      .map(function (node) { return visible ? visibleText(node) : ariaText(node); });
    const text = squash(parts);
    return text === '' ? null : text;
  }
  function uniquePath(el) {
    const parts = [];
    let node = el;
    while (node && node.nodeType === 1 && node !== document.documentElement) {
      const parent = node.parentElement;
      if (!parent) return null;
      let index = 1;
      for (const sibling of parent.children) { if (sibling === node) break; index++; }
      parts.unshift(node.tagName.toLowerCase() + ':nth-child(' + index + ')');
      node = parent;
    }
    parts.unshift('html');
    const selector = parts.join(' > ');
    // RE-RESOLVE AND RE-VERIFY, design §3 layer 2. A path built from
    // nth-child indices is unique by construction; this asserts the
    // construction rather than trusting it, in the one place where it is
    // cheap to check and where being wrong puts the right answer in the
    // wrong box.
    const found = document.querySelectorAll(selector);
    if (found.length !== 1 || found[0] !== el) return null;
    return selector;
  }
  // The extraction scope, resolved identically by BOTH scripts -- the
  // enumerate pass and the label pass must agree on it, or the label
  // ladder's scope boundary (rung 6) would stop somewhere the enumerate
  // pass never scoped to. Returns null when no selector matched, which
  // the callers read as "the whole document": Ashby's real apply form has
  // no form element at all.
  function resolveScopeRoot(selectors) {
    for (const selector of selectors) {
      const matches = Array.prototype.slice.call(document.querySelectorAll(selector));
      if (matches.length === 0) continue;
      // THE BIGGEST MATCH, not the first. The generic adapter's root
      // selector is a bare form tag, and a page whose header carries a
      // one-box search form before the apply form would otherwise scope
      // the whole extraction to the search box. Vendor adapters pin an
      // id, so they have one match and nothing changes for them.
      return matches.reduce(function (best, candidate) {
        return candidate.querySelectorAll('input, select, textarea').length >
          best.querySelectorAll('input, select, textarea').length
          ? candidate
          : best;
      });
    }
    return null;
  }
  function ownLabelText(el) {
    if (el.id && idsNamed(el.id) === 1) {
      const forLabel = document.querySelector('label[for="' + CSS.escape(el.id) + '"]');
      if (forLabel) return visibleText(forLabel);
    }
    const ancestor = el.closest('label');
    if (ancestor) return visibleText(ancestor);
    return '';
  }
`;

function jsonLiteral(value: unknown): string {
  return JSON.stringify(value ?? null);
}

/**
 * Script 1: enumerate. Returns facts about every control element inside
 * the adapter's form root, plus the vendor fingerprint and the apply
 * link. No grouping, no classification, no exclusion beyond the
 * adapter's own `excludeSelectors` (which need `Element.matches`).
 */
export function buildEnumerateScript(
  adapter: AtsAdapter,
  fingerprints: readonly { vendor: AtsVendor; selectors: readonly string[] }[],
  botCheckTokens: readonly string[],
): string {
  const rules = adapter.domRules;
  return `(() => {
  ${PAGE_HELPERS}
  const CONTROL_SELECTOR = 'input, select, textarea';
  const fingerprints = ${jsonLiteral(fingerprints)};
  const matchedVendors = fingerprints
    .filter(function (entry) {
      return entry.selectors.length > 0 &&
        entry.selectors.every(function (s) { return document.querySelector(s) !== null; });
    })
    .map(function (entry) { return entry.vendor; });

  const root = resolveScopeRoot(${jsonLiteral(rules.formRootSelectors)});
  const rootMatched = root !== null;
  // Ashby's apply form has no <form> element at all, so "no root matched"
  // is a normal page, not a broken one: fall back to the document.
  const scope = root || document;

  let applyLinkHref = null;
  for (const selector of ${jsonLiteral(adapter.applyLinkSelectors ?? [])}) {
    const link = document.querySelector(selector);
    if (link && link.getAttribute('href')) { applyLinkHref = link.getAttribute('href'); break; }
  }

  const excludeSelectors = ${jsonLiteral(rules.excludeSelectors ?? [])};
  // Matched with Element.matches, exactly like excludeSelectors above.
  const fetchedOptionSelectors = ${jsonLiteral(
    (rules.fetchedOptionControls ?? []).map((rule) => rule.controlSelector),
  )};

  // THE BOT-CHECK SWEEP RUNS OVER THE WHOLE DOCUMENT, not the form root,
  // and this is a measured correction rather than belt and braces:
  // Greenhouse and Ashby both append their reCAPTCHA response textarea to
  // the BODY, outside the form entirely (Lever keeps its hCaptcha input
  // inside the form). Scoping it away means the plan meets no bot check
  // at all on two of the three vendors we have adapters for, and design
  // 6.3 wants it refused by name, not missed.
  const elements = Array.prototype.slice.call(scope.querySelectorAll(CONTROL_SELECTOR));
  for (const token of ${jsonLiteral(botCheckTokens)}) {
    const escaped = token.replace(/["\\\\]/g, '\\\\$&');
    const selector = ['input', 'textarea']
      .map(function (tag) {
        return tag + '[name*="' + escaped + '" i], ' + tag + '[id*="' + escaped + '" i]';
      })
      .join(', ');
    for (const el of document.querySelectorAll(selector)) {
      if (elements.indexOf(el) === -1) elements.push(el);
    }
  }

  const records = [];
  for (const el of elements) {
    if (excludeSelectors.some(function (s) { return el.matches(s); })) continue;
    const selector = uniquePath(el);
    if (selector === null) {
      // Cannot be addressed uniquely. Reported, never silently dropped --
      // see assertUniqueHandles in ../fields/inventory.ts.
      records.push({ selector: null, tag: el.tagName.toLowerCase() });
      continue;
    }
    const form = el.form || null;
    const tag = el.tagName.toLowerCase();
    const maxLengthAttr = el.getAttribute('maxlength');
    const maxLength = maxLengthAttr === null ? null : Number.parseInt(maxLengthAttr, 10);
    records.push({
      selector: selector,
      tag: tag,
      type: tag === 'input' ? (el.getAttribute('type') || 'text').toLowerCase() : null,
      role: el.getAttribute('role'),
      domId: el.id || null,
      domName: el.getAttribute('name'),
      autocomplete: el.getAttribute('autocomplete'),
      requiredAttr: el.hasAttribute('required') || el.getAttribute('aria-required') === 'true',
      // el.matches(':disabled'), not el.disabled: a control inside a
      // <fieldset disabled> is disabled by the fieldset while its OWN
      // .disabled property reads false, so the property alone lets a
      // whole disabled section into the inventory as answerable fields.
      disabled: el.matches(':disabled'),
      styleHidden: isStyleHidden(el) || el.closest('[hidden]') !== null,
      ariaHidden: el.closest('[aria-hidden="true"]') !== null,
      duplicateDomId: el.id ? idsNamed(el.id) > 1 : false,
      checked: el.checked === true,
      optionValue: el.getAttribute('value'),
      optionLabel: ownLabelText(el),
      maxLength: Number.isFinite(maxLength) && maxLength > 0 ? maxLength : null,
      accept: el.getAttribute('accept'),
      multiple: el.hasAttribute('multiple'),
      formSelector: form ? uniquePath(form) : null,
      selectOptions: tag === 'select'
        ? Array.prototype.map.call(el.options, function (option) {
            return { value: option.value, label: visibleText(option) || (option.textContent || '').trim() };
          })
        : null,
      accessibleName: el.getAttribute('aria-label') || labelledByText(el, false),
      fetchedOptions: fetchedOptionSelectors.some(function (sel) { return el.matches(sel); }),
    });
  }
  return { matchedVendors: matchedVendors, rootMatched: rootMatched, applyLinkHref: applyLinkHref, records: records };
})()`;
}

/** One group of control elements whose shared label is being asked for. */
export interface LabelQuery {
  /** Every member's unique selector, in document order. */
  selectors: readonly string[];
}

/**
 * Script 2: resolve ONE visible label per control group, by the ladder
 * written out in `fields/inventory.ts`. It runs after grouping because
 * three of its rungs are guarded by "this container holds exactly this
 * group and nothing else" -- the guard that stops a container holding two
 * fields from labelling both of them with the first one's text.
 */
export function buildLabelScript(
  adapter: AtsAdapter,
  queries: readonly LabelQuery[],
  allControlSelectors: readonly string[],
): string {
  const rules = adapter.domRules;
  return `(() => {
  ${PAGE_HELPERS}
  const WRAPPER_SELECTOR = ${jsonLiteral(rules.fieldWrapperSelector)};
  const LABEL_SELECTOR = ${jsonLiteral(rules.fieldLabelSelector)};
  const GENERIC_WRAPPER_DEPTH = 5;
  const SCOPE_ROOT = resolveScopeRoot(${jsonLiteral(rules.formRootSelectors)});
  const all = ${jsonLiteral(allControlSelectors)}
    .map(function (s) { return document.querySelector(s); })
    .filter(Boolean);

  function controlsIn(container) {
    return all.filter(function (el) { return container.contains(el); });
  }
  function holdsExactly(container, members) {
    const inside = controlsIn(container);
    return inside.length === members.length &&
      members.every(function (el) { return inside.indexOf(el) !== -1; });
  }
  function commonAncestor(members) {
    let node = members[0];
    while (node && !members.every(function (el) { return node.contains(el); })) {
      node = node.parentElement;
    }
    return node;
  }

  return ${jsonLiteral(queries)}.map(function (query) {
    const members = query.selectors
      .map(function (s) { return document.querySelector(s); })
      .filter(Boolean);
    if (members.length === 0) return '';

    // Rung 1 -- the adapter's own field wrapper, guarded.
    if (WRAPPER_SELECTOR) {
      const wrapper = members[0].closest(WRAPPER_SELECTOR);
      if (wrapper && holdsExactly(wrapper, members) && LABEL_SELECTOR) {
        const labelEl = wrapper.querySelector(LABEL_SELECTOR);
        const text = visibleText(labelEl);
        if (text) return text;
      }
    }

    // Rung 2 -- a native grouping element, guarded the same way.
    const fieldset = members[0].closest('fieldset');
    if (fieldset && holdsExactly(fieldset, members)) {
      const legend = fieldset.querySelector(':scope > legend');
      const text = visibleText(legend);
      if (text) return text;
    }
    const group = members[0].closest('[role="group"], [role="radiogroup"]');
    if (group && holdsExactly(group, members)) {
      const text = group.getAttribute('aria-label') || labelledByText(group, true) || '';
      if (text) return text.replace(/\\s+/g, ' ').trim();
    }

    if (members.length === 1) {
      const el = members[0];
      // Rung 3 -- id association, ONLY when the id is unique. A duplicate
      // id associates every matching label with the FIRST element of that
      // id, so the second control would silently inherit the first one's
      // question. Design §3 layer 2 is about exactly this.
      if (el.id && idsNamed(el.id) === 1) {
        const forLabel = document.querySelector('label[for="' + CSS.escape(el.id) + '"]');
        const text = visibleText(forLabel);
        if (text) return text;
      }
      // Rung 4 -- aria-labelledby pointing at RENDERED text. This is not
      // the accessible name being used as a source (design §3.1 rule 1
      // forbids that): it is the visible text of a real label element,
      // reached by a pointer instead of by 'for'. Greenhouse's comboboxes
      // are labelled this way and no other rung finds them.
      const referenced = labelledByText(el, true);
      if (referenced) return referenced;
      // Rung 5 -- a wrapping <label>.
      const ancestorLabel = el.closest('label');
      if (ancestorLabel) {
        const text = visibleText(ancestorLabel);
        if (text) return text;
      }
    }

    // Rung 6 -- the generic field wrapper: the nearest few ancestors that
    // hold this group and nothing else, searched for a <label>/<legend>.
    // Only label elements, never the ancestor's own prose: page prose is
    // the prompt-injection surface the inventory exists to exclude
    // (design §3).
    let node = commonAncestor(members);
    for (let depth = 0; node && depth < GENERIC_WRAPPER_DEPTH; depth++) {
      if (holdsExactly(node, members)) {
        const labelEl = node.querySelector('label, legend');
        const text = visibleText(labelEl);
        if (text) return text;
      }
      // STOP AT THE SCOPE ROOT. Without this the walk leaves the form and
      // reaches <body>, where holdsExactly is trivially satisfied -- the
      // 'all' list only ever contains controls from inside the scope, so
      // a container holding every control in the DOCUMENT still "holds
      // exactly this group" as far as this function can see -- and
      // body.querySelector('label') then hands back the first label on
      // the page, belonging to some other form entirely. Measured: a page
      // with a header search box and an apply form below it labelled the
      // search box "Name".
      if (node === SCOPE_ROOT) break;
      node = node.parentElement;
    }
    return '';
  });
})()`;
}

// --------------------------------------------------------------------------
// THE SUBMIT CONTROL, AND THE POST-FILL VALIDITY SWEEP (ticket af70329,
// child #5, design §5.1 steps 5 and 9, §6.5).
//
// Both are reads, which is why they are here rather than in
// ../submission/: this file is "the only code in ApplyBot that runs INSIDE
// the page" and that is worth keeping true. Everything these two return is
// a FACT; every decision made from them -- which candidate is the submit
// control, whether a form is multi-page, whether a still-invalid control
// matters -- is in ../submission/submit-control.ts and ../submission/fill.ts,
// typed and unit-tested.
// --------------------------------------------------------------------------

/**
 * One control that could plausibly move the form forward, as the page
 * reported it. "Plausibly" is the page's job only in the weakest sense:
 * it returns every button-shaped element in the form, with no opinion
 * about which one submits.
 */
export interface RawSubmitCandidate {
  /** A `:nth-child` path from <html>, verified unique IN THE PAGE. */
  selector: string;
  tag: string;
  /** Lowercased `type` attribute, or null when it has none. */
  type: string | null;
  domId: string | null;
  domName: string | null;
  /**
   * The rendered, innerText-style label -- the same `visibleText` the
   * inventory's labels use, so "what the human sees" means one thing in
   * this codebase. Falls back to `value` (an `<input type=submit>` carries
   * its label there) and then to `aria-label`, which is all an icon-only
   * button has.
   */
  label: string;
  /**
   * Is this button inside the adapter's form root?
   *
   * MEASURED, AND THE REASON THIS PROBE IS DOCUMENT-WIDE: Ashby's real
   * submit button is OUTSIDE its form root -- confirmed on the committed
   * fixture, where a form-scoped search finds a file-upload button and four
   * yes/no buttons and no submit at all. A form-scoped probe therefore
   * cannot submit on one of the three vendors we ship adapters for. The
   * caller prefers in-form candidates and only widens when there are none,
   * so Greenhouse and Lever are unaffected.
   */
  inFormRoot: boolean;
  disabled: boolean;
  /** `display:none` / `visibility:hidden` / `[hidden]` on it or an ancestor. */
  styleHidden: boolean;
  ariaHidden: boolean;
}

export interface SubmitProbeResult {
  candidates: RawSubmitCandidate[];
  /**
   * A step indicator ANYWHERE IN THE DOCUMENT (design §6.5's third
   * signal). Document-wide and not form-scoped on purpose: the committed
   * multi-page fixture renders `role="progressbar"` as a sibling of the
   * form, not inside it, and so does every real wizard this design looked
   * at -- a progress bar belongs to the page, not to the form.
   */
  stepIndicatorText: string | null;
  /** Did one of the adapter's `formRootSelectors` match? */
  rootMatched: boolean;
}

/**
 * Script 3: every button-shaped control in the document, each marked with
 * whether it is inside the adapter's form root, plus the step indicator.
 *
 * `[role="button"]` is included because Ashby's yes/no answers are
 * `<button>`s and a vendor may render its submit as a div -- the caller
 * then has to tell nine option buttons from one submit, which is exactly
 * the decision that belongs in Node.
 *
 * A STEP INDICATOR MUST LOOK LIKE ONE, which is a MEASURED NARROWING of
 * design §6.5's detection list rather than an interpretation of it. §6.5
 * names `role="progressbar"` as a signal on its own; the committed Ashby
 * fixture ships `<span role="progressbar" aria-label="Loading...">`, a
 * loading spinner, so that signal alone declares every Ashby application a
 * multi-page flow and pauses it. The element must therefore also SAY
 * something about steps -- "Step 1 of 3", "Page 2 of 4", or the word
 * "step" -- which the committed multi-page fixture does and the spinner
 * does not.
 */
export function buildSubmitProbeScript(adapter: AtsAdapter): string {
  const rules = adapter.domRules;
  return `(() => {
  ${PAGE_HELPERS}
  const CANDIDATE_SELECTOR = 'button, input[type="submit"], input[type="button"], input[type="image"], [role="button"]';
  // EXACTLY design §6.5's list, and deliberately not one selector more: a
  // false multi-page verdict stops a single-page application that would
  // have worked, so this vocabulary is the design's, not an improvisation.
  const STEP_INDICATOR_SELECTOR = '[role="progressbar"], [aria-label*="step" i]';
  const STEP_COUNT_TEXT = /(?:step|page)\s+\d+\s+of\s+\d+/i;
  const STEP_WORD = /(?:^|[^a-z])steps?(?:[^a-z]|$)/i;

  const root = resolveScopeRoot(${jsonLiteral(rules.formRootSelectors)});
  const excludeSelectors = ${jsonLiteral(rules.excludeSelectors ?? [])};

  const candidates = [];
  for (const el of document.querySelectorAll(CANDIDATE_SELECTOR)) {
    if (excludeSelectors.some(function (s) { return el.matches(s); })) continue;
    const selector = uniquePath(el);
    // An unaddressable button is DROPPED rather than reported: unlike a
    // field, a button nobody can reach is not an unanswered question. It
    // can only ever reduce the candidate list, and the caller refuses to
    // act on an empty or ambiguous one.
    if (selector === null) continue;
    candidates.push({
      selector: selector,
      tag: el.tagName.toLowerCase(),
      type: el.getAttribute('type') ? el.getAttribute('type').toLowerCase() : null,
      domId: el.id || null,
      domName: el.getAttribute('name'),
      label: visibleText(el) || (el.getAttribute('value') || '').trim() || (el.getAttribute('aria-label') || '').trim(),
      inFormRoot: root !== null && root.contains(el),
      disabled: el.matches(':disabled') || el.getAttribute('aria-disabled') === 'true',
      styleHidden: isStyleHidden(el) || el.closest('[hidden]') !== null,
      ariaHidden: el.closest('[aria-hidden="true"]') !== null,
    });
  }

  let stepIndicatorText = null;
  for (const el of document.querySelectorAll(STEP_INDICATOR_SELECTOR)) {
    if (isAriaHidden(el)) continue;
    const text = visibleText(el) || (el.getAttribute('aria-label') || '').trim();
    if (text && (STEP_COUNT_TEXT.test(text) || STEP_WORD.test(text))) {
      stepIndicatorText = text;
      break;
    }
  }
  if (stepIndicatorText === null) {
    const bodyText = visibleText(document.body);
    const match = bodyText ? bodyText.match(STEP_COUNT_TEXT) : null;
    if (match) stepIndicatorText = match[0];
  }

  return { candidates: candidates, stepIndicatorText: stepIndicatorText, rootMatched: root !== null };
})()`;
}

/**
 * Script 4: the paths of every field control the BROWSER itself considers
 * invalid, for design §5.1 step 9's pre-submit sweep.
 *
 * `input, select, textarea` only, never a bare `:invalid`: a `<form>` is
 * `:invalid` whenever any of its fields is, so an unfiltered sweep reports
 * the form as its own first offender. Measured, not reasoned about.
 *
 * The caller intersects these with the inventory's own handles and ignores
 * anything else -- Greenhouse ships nine `required aria-hidden` validation
 * decoys that are permanently invalid and deliberately not in the
 * inventory (see ../fields/inventory.ts's `isFieldRecord`).
 */
export function buildValidityProbeScript(adapter: AtsAdapter): string {
  const rules = adapter.domRules;
  return `(() => {
  ${PAGE_HELPERS}
  const root = resolveScopeRoot(${jsonLiteral(rules.formRootSelectors)});
  const scope = root || document;
  const invalid = [];
  for (const el of scope.querySelectorAll('input:invalid, select:invalid, textarea:invalid')) {
    const selector = uniquePath(el);
    if (selector !== null) invalid.push(selector);
  }
  return invalid;
})()`;
}

/**
 * Script 5: the values a `<select multiple>` currently has selected.
 *
 * Playwright's `Locator.inputValue()` returns only the FIRST selected
 * option, and a string passed to `Locator.evaluate()` is evaluated as an
 * expression with no element bound to it -- measured, it returns
 * `undefined` -- so neither of the obvious routes can read this. One more
 * tiny page script is the honest answer, and it belongs here with the other
 * four.
 *
 * The selector is OUR OWN `:nth-child` path, inlined exactly as
 * buildLabelScript already inlines its queries' paths. It carries no page
 * CONTENT: only tag names and child indices, built and re-verified by
 * `uniquePath` above.
 */
export function buildSelectedOptionsScript(selector: string): string {
  return `(() => {
  const el = document.querySelector(${jsonLiteral(selector)});
  if (!el || !el.selectedOptions) return null;
  return Array.prototype.map.call(el.selectedOptions, function (option) { return option.value; });
})()`;
}

/**
 * A rendered bot-check challenge, as the page reported it (design §6.3's
 * last detection bullet: "a visible challenge widget (the above, rendered
 * with non-zero size)").
 *
 * WHY A SEPARATE PROBE FROM THE RESPONSE FIELD. The inventory already
 * keeps every captcha RESPONSE control -- `BOT_CHECK_NAME_TOKENS`, a
 * hidden input on Lever and a `display:none` textarea on Greenhouse and
 * Ashby -- and ../fields/plan.ts refuses to answer it. That covers the
 * INVISIBLE case §6.3 hands to the destination policy. It cannot cover the
 * visible one, for a measured reason: the response field of a rendered
 * hCaptcha is still a zero-size hidden input, so "is a challenge on
 * screen" is not a question the field inventory can answer at all. The
 * widget CONTAINER is the only thing with a size, and it is not a form
 * control.
 */
export interface RenderedChallenge {
  /** A `:nth-child` path from <html>, verified unique IN THE PAGE. */
  selector: string;
  /** The vendor-ish marker that matched -- a class, an attribute, a host. */
  marker: string;
  width: number;
  height: number;
}

/**
 * Markers that identify a challenge WIDGET (not its response field).
 * §6.3's list, plus the two container classes each vendor's own script
 * renders into, which is what a captured fixture shows.
 */
const CHALLENGE_WIDGET_SELECTORS: readonly string[] = [
  ".h-captcha",
  ".g-recaptcha",
  ".cf-turnstile",
  ".application--turnstile",
  "[data-sitekey]",
  "[data-hcaptcha-widget-id]",
];

/**
 * §6.3's "any cross-origin `iframe` whose src host is a known challenge
 * host". Suffix-matched on the registrable name so a subdomain
 * (`newassets.hcaptcha.com`, `www.google.com/recaptcha`) is covered and a
 * lookalike (`hcaptcha.com.evil.test`) is not.
 */
const CHALLENGE_FRAME_HOST_SUFFIXES: readonly string[] = [
  "hcaptcha.com",
  "recaptcha.net",
  "google.com",
  "challenges.cloudflare.com",
];

/**
 * reCAPTCHA'S INVISIBLE BADGE IS NOT A CHALLENGE (ticket 98c9697's review
 * fix, design §6.3's split).
 *
 * The standard invisible-reCAPTCHA integration appends a floating
 * `div.grecaptcha-badge` to the page -- 256x60, containing an
 * `api2/anchor?...&size=invisible` iframe and the response textarea -- on
 * EVERY page load, whether or not this session will ever be challenged.
 * The frame-host rule below matched that iframe on `google.com` +
 * `/recaptcha`, cleared the 8px threshold on both dimensions, and so
 * reported a "rendered challenge" for a page carrying nothing but the
 * badge.
 *
 * That contradicts §6.3's own split (an invisible check present is the
 * DESTINATION POLICY's call, not the unconditional pause) and it is the one
 * thing in this ticket that changed behaviour TODAY: `plan`'s challenge
 * pause runs before the fill-permission decision, so a `prep_only` job on
 * such a page paused `needs_human` instead of succeeding `prepared-only`,
 * and every destination is `prep_only` today. §7's table does make a
 * prep_only pause correct on a REAL widget; a badge is not a widget.
 *
 * NO COMMITTED FIXTURE COULD EVER HAVE SEEN THIS, which the `fable`
 * re-review established and is worth keeping: the Greenhouse and Ashby
 * captures do carry the badge div, but the capture STRIPPED its anchor
 * iframe -- zero hits for `api2/anchor` in either file. The false pause
 * was real on the live pages and structurally invisible to the fixtures.
 *
 * THE SKIP IS THE ANCHOR FRAME, AND ONLY ON reCAPTCHA'S OWN HOSTS. An
 * iframe is skipped when its host matches one of the suffixes below, its
 * path starts `/recaptcha`, its path ends `/anchor`, and its query says
 * `size=invisible`. The host binding is not decoration: written as an
 * unconditional `continue` ahead of the host loop, which is how this fix
 * was first made, it skipped ANY iframe on ANY host whose path ended
 * `/anchor` with that parameter -- measured, a visible 304x78
 * `newassets.hcaptcha.com/foo/anchor?size=invisible` frame went from
 * `rendered` to `none`. That was not reachable today (hCaptcha's
 * parameters ride the fragment, Turnstile's path does not end `/anchor`),
 * but a safety control whose comment overstates how narrow it is cannot be
 * reasoned about by the next reader.
 *
 * WHY THIS CANNOT HIDE A REAL reCAPTCHA CHALLENGE. The thing a human is
 * asked to solve is a SEPARATE `api2/bframe` iframe, which reCAPTCHA
 * appends to its own top-level overlay div -- not inside
 * `.grecaptcha-badge` -- and whose src carries no `size=invisible`. This
 * skip does not reach it. The visible checkbox widget is likewise
 * untouched: its anchor frame declares `size=normal` and lives inside
 * `.g-recaptcha`.
 *
 * THERE WAS A SECOND SKIP AND IT IS GONE: anything inside
 * `.grecaptcha-badge`. On Google's real markup it did NOTHING. The badge
 * holds `.grecaptcha-logo`, the anchor iframe, `.grecaptcha-error` and the
 * `g-recaptcha-response` textarea; none of those but the iframe matches
 * any marker in the two lists above (`g-recaptcha-response` is not the
 * class `.g-recaptcha`), and the iframe is already skipped by the anchor
 * rule. The re-review proved neither mechanism was individually pinned --
 * removing either one ALONE left the suite green -- and that the container
 * test was the sole reason two constructed pages escaped: a `bframe`
 * overlay inside a `.grecaptcha-badge` wrapper, and a visible
 * `size=normal` checkbox inside one. Both need an employer to put Google's
 * own class on their own wrapper, so neither is the threat model, but both
 * are closed at zero cost on genuine markup by not having the skip at all.
 *
 * IF THAT EVER CHANGES -- an anchor frame that is challengeable while
 * still declaring `size=invisible` -- this skip becomes a false negative.
 * It is deliberately narrow (these two hosts, one path prefix, one path
 * suffix, one query parameter) so the blast radius of being wrong is this
 * paragraph rather than the whole rule.
 */
const RECAPTCHA_ANCHOR_FRAME_HOST_SUFFIXES: readonly string[] = ["google.com", "recaptcha.net"];

/**
 * Script 6: every bot-check challenge currently RENDERED, with its size.
 *
 * Document-wide and not form-scoped, for the same reason the submit probe
 * is: a challenge is drawn by a third-party script into wherever it likes,
 * including an overlay outside the form root. The caller (design §6.3,
 * ../submission/bot-check.ts) decides what a non-zero size means; this
 * returns measurements, not a verdict.
 *
 * A google.com iframe is only a challenge when its PATH names reCAPTCHA --
 * `google.com` is on the host list because `www.google.com/recaptcha/api2`
 * is where reCAPTCHA's frame actually lives, and treating every Google
 * iframe (Maps, a font preview, an embedded doc) as a captcha would pause
 * applications that have none. And a reCAPTCHA frame is only a challenge
 * when it is not the invisible badge's ANCHOR frame -- see
 * RECAPTCHA_ANCHOR_FRAME_HOST_SUFFIXES above, which is the whole of the
 * exception and the reason for it.
 */
export function buildChallengeProbeScript(): string {
  return `(() => {
  ${PAGE_HELPERS}
  const WIDGET_SELECTORS = ${jsonLiteral(CHALLENGE_WIDGET_SELECTORS)};
  const FRAME_HOSTS = ${jsonLiteral(CHALLENGE_FRAME_HOST_SUFFIXES)};
  const RECAPTCHA_HOSTS = ${jsonLiteral(RECAPTCHA_ANCHOR_FRAME_HOST_SUFFIXES)};
  const found = [];
  const seen = new Set();

  // The invisible-reCAPTCHA badge's ANCHOR frame, and only it. See
  // RECAPTCHA_ANCHOR_FRAME_HOST_SUFFIXES above for why this cannot hide a
  // real challenge: the solve overlay is a /bframe frame, which carries
  // neither this path nor this parameter.
  function isInvisibleAnchorFrame(url, pathname) {
    return pathname.indexOf('/recaptcha') === 0
      && pathname.lastIndexOf('/anchor') === pathname.length - '/anchor'.length
      && url.searchParams.get('size') === 'invisible';
  }

  function record(el, marker) {
    const selector = uniquePath(el);
    // An unaddressable widget is still a widget, and this probe's answer is
    // "is a human being asked to prove something", not "can ApplyBot reach
    // it". The path is reported for the record where there is one; the
    // marker is what the decision reads.
    const key = (selector || marker) + '#' + marker;
    if (seen.has(key)) return;
    seen.add(key);
    const rect = el.getBoundingClientRect();
    found.push({
      selector: selector === null ? '' : selector,
      marker: marker,
      width: Math.round(rect.width),
      height: Math.round(rect.height),
    });
  }

  for (const selector of WIDGET_SELECTORS) {
    for (const el of document.querySelectorAll(selector)) {
      if (isAriaHidden(el) || isStyleHidden(el)) continue;
      record(el, selector);
    }
  }

  for (const frame of document.querySelectorAll('iframe[src]')) {
    if (isAriaHidden(frame) || isStyleHidden(frame)) continue;
    let host = null;
    let pathname = '';
    let invisibleAnchor = false;
    try {
      const url = new URL(frame.getAttribute('src'), document.baseURI);
      host = url.hostname.toLowerCase();
      pathname = url.pathname.toLowerCase();
      invisibleAnchor = isInvisibleAnchorFrame(url, pathname);
    } catch (err) { continue; }
    if (host === null) continue;
    for (const suffix of FRAME_HOSTS) {
      if (host !== suffix && !host.endsWith('.' + suffix)) continue;
      if (suffix === 'google.com' && pathname.indexOf('/recaptcha') !== 0) continue;
      // INSIDE the host loop on purpose: the anchor skip applies to
      // reCAPTCHA's own hosts and to nothing else. Ahead of this loop it
      // silently covered every host on the list.
      if (invisibleAnchor && RECAPTCHA_HOSTS.indexOf(suffix) !== -1) break;
      record(frame, 'iframe ' + suffix);
      break;
    }
  }

  return found;
})()`;
}

/**
 * What the page looks like AFTER the one click (design §5.4 condition 3).
 *
 * THREE FACTS, NO VERDICT, and the split matters: condition 3 is
 * "the adapter's confirmation assertion passes -- or, where the adapter
 * has none, the form is gone *and* nothing on the page reads as an error".
 * Both halves of that are decided in Node (../submission/submit.ts), from
 * these three readings, so the rule is unit-testable without a browser.
 *
 * `errorPhrase` is §5.4's own vocabulary, verbatim: *error, failed, could
 * not, unable, try again, something went wrong, please resubmit*. It is
 * searched in the rendered text only -- a `display:none` error template
 * that every vendor ships would otherwise report an error on a perfectly
 * clean confirmation page.
 */
export interface PostSubmitProbeResult {
  /** Did any of the adapter's form-root selectors still match? */
  formPresent: boolean;
  /** The first §5.4 error-vocabulary phrase found in rendered text, or null. */
  errorPhrase: string | null;
  /**
   * Whether the adapter's declared confirmation selector matched. `null`
   * when the adapter declared none -- which is NOT the same as `false`, and
   * conflating them is how "this vendor has no positive assertion" turns
   * into "this vendor's assertion failed".
   */
  confirmationFound: boolean | null;
}

/**
 * Script 7: the post-click page state.
 *
 * Note it re-resolves the FORM ROOT rather than the submit button: §5.4
 * condition 3's fallback is "the form is gone", and a vendor that disables
 * its button while leaving the form on screen has not confirmed anything.
 */
export function buildPostSubmitProbeScript(
  adapter: AtsAdapter,
  confirmationSelector: string | undefined,
): string {
  const rules = adapter.domRules;
  return `(() => {
  ${PAGE_HELPERS}
  const ERROR_PHRASES = ${jsonLiteral([
    "error",
    "failed",
    "could not",
    "unable",
    "try again",
    "something went wrong",
    "please resubmit",
  ])};
  const root = resolveScopeRoot(${jsonLiteral(rules.formRootSelectors)});
  const text = visibleText(document.body).toLowerCase();
  let errorPhrase = null;
  for (const phrase of ERROR_PHRASES) {
    if (text.indexOf(phrase) !== -1) { errorPhrase = phrase; break; }
  }
  const confirmation = ${jsonLiteral(confirmationSelector ?? null)};
  return {
    formPresent: root !== null,
    errorPhrase: errorPhrase,
    confirmationFound: confirmation === null ? null : document.querySelector(confirmation) !== null,
  };
})()`;
}
