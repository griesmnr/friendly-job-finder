import { readFileSync } from "node:fs";
import path from "node:path";
import { type Browser, type Page, chromium } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { genericAdapter } from "../src/applybot/ats/adapters/generic.js";
import { readAtsContext } from "../src/applybot/ats/read.js";
import type { AtsAdapter } from "../src/applybot/ats/types.js";
import {
  ControlUniquenessError,
  type ExtractedInventory,
  UNVALUED_OPTION_SUBMITS,
  formPresent,
  probePage,
  readFieldInventory,
  resolveControl,
} from "../src/applybot/fields/inventory.js";
import { buildMapperPayload } from "../src/applybot/fields/mapper.js";
import type { InventoryControl } from "../src/applybot/fields/types.js";
import {
  type ApplyBotFormFixtureServer,
  CAPTURED_FORMS,
  EDGE_CASE_FORMS,
  startApplyBotFormFixtureServer,
} from "./helpers/applybot-form-fixture.js";

// --------------------------------------------------------------------------
// Ticket 4a812f0 (ApplyBot epic 7dfa30b child #4), the BROWSER half:
// layer 2 (design docs/applybot-form-filling.md §3) run against child #1's
// three captured vendor forms and against the duplicate-id page this
// ticket adds.
//
// These are the tests that can be wrong in a way the pure ones cannot: a
// rule can be right in the abstract and still miss what Greenhouse
// actually ships. Every assertion below that looks oddly specific is
// specific because the fixture made it so, and the comment says which.
//
// Chromium is launched exactly as test/applybot-form-fixtures.test.ts
// launches it: plain `chromium.launch({ headless: true })`. The ApplyBot
// browser hardening (sandbox verification, the WebRTC flag, the egress
// proxy) is runBrowserJob's, and this is a DOM-reading test, not a job.
// --------------------------------------------------------------------------

const API_DIR = new URL("..", import.meta.url).pathname;
const FIXTURES_DIR = path.join(API_DIR, "test/fixtures/applybot-forms");

/** Design §3.2's own unit: "token counts from measured character counts at 4 chars/token". */
function approxTokens(text: string): number {
  return Math.round(text.length / 4);
}

/** The kinds that publish an `options[]` list (fields/inventory.ts's `optionsFor`). */
const OPTION_KINDS = new Set(["radio_group", "multi_select"]);

/**
 * The kinds `submission/fill.ts`'s `setOneOption` addresses BY OPTION --
 * a lone checkbox has no `options[]` of its own but is still reached with
 * the published key when the plan carries an `option` value for it.
 */
const OPERABLE_OPTION_KINDS = new Set(["radio_group", "multi_select", "checkbox"]);

function capturedRoute(name: string): string {
  const route = (CAPTURED_FORMS as Record<string, string | undefined>)[name];
  if (route === undefined) throw new Error(`no captured fixture named ${name}`);
  return route;
}

function byDomName(inventory: ExtractedInventory, name: string): InventoryControl {
  const found = inventory.inventory.controls.filter((control) => control.domName === name);
  if (found.length !== 1) {
    throw new Error(`expected exactly one control named ${name}, found ${found.length}`);
  }
  return found[0];
}

function byDomId(inventory: ExtractedInventory, id: string): InventoryControl {
  const found = inventory.inventory.controls.filter((control) => control.domId === id);
  if (found.length !== 1) {
    throw new Error(`expected exactly one control with id ${id}, found ${found.length}`);
  }
  return found[0];
}

function byLabelContaining(inventory: ExtractedInventory, needle: string): InventoryControl {
  const found = inventory.inventory.controls.filter((control) =>
    control.visibleLabel.includes(needle),
  );
  if (found.length !== 1) {
    throw new Error(`expected exactly one control labelled like ${needle}, found ${found.length}`);
  }
  return found[0];
}

describe("ApplyBot inventory, read from the three captured vendor forms", () => {
  let browser: Browser;
  let server: ApplyBotFormFixtureServer;
  let page: Page;
  const extracted = new Map<string, ExtractedInventory>();
  const adapters = new Map<string, AtsAdapter>();

  beforeAll(async () => {
    browser = await chromium.launch({ headless: true });
    server = await startApplyBotFormFixtureServer();
    page = await browser.newPage();
    for (const [name, route] of Object.entries(CAPTURED_FORMS)) {
      await page.goto(server.urlFor(route));
      const context = await readAtsContext(page);
      adapters.set(name, context.resolution.adapter);
      extracted.set(name, await readFieldInventory(page, context.resolution.adapter));
    }
  }, 120_000);

  afterAll(async () => {
    await page?.close();
    await browser?.close();
    await server?.close();
  });

  it("each form resolves to its vendor from the DOM alone -- the fixture URL is loopback", () => {
    // The fixture server is 127.0.0.1, so the URL names no vendor at all.
    // Everything below therefore rests on the DOM fingerprint, which is
    // the same path an embedded board takes.
    for (const [name, adapter] of adapters) {
      expect(adapter.vendor, name).toBe(name);
    }
  });

  it("every control has the extractor's own handle, and no two share an element", () => {
    for (const [name, result] of extracted) {
      const ids = result.inventory.controls.map((control) => control.controlId);
      expect(new Set(ids).size, name).toBe(ids.length);
      const selectors = [...result.handles.values()].flatMap((handle) =>
        handle.members.map((member) => member.selector),
      );
      expect(new Set(selectors).size, name).toBe(selectors.length);
      // And no controlId is the page's own id under another name.
      for (const control of result.inventory.controls) {
        expect(control.controlId, name).toMatch(/^ctl-\d+$/);
      }
    }
  });

  it("Greenhouse: the identity fields are read, with the asterisk stripped by the hidden-subtree rule", () => {
    const greenhouse = extracted.get("greenhouse");
    if (!greenhouse) throw new Error("greenhouse not extracted");
    const firstName = byDomId(greenhouse, "first_name");
    // The rendered label is `First Name<span aria-hidden="true">*</span>`.
    // Design §3.1 rule 1 excludes aria-hidden subtrees, so the asterisk is
    // not part of the question; requiredness comes from aria-required.
    expect(firstName.visibleLabel).toBe("First Name");
    expect(firstName.required).toBe(true);
    expect(firstName.kind).toBe("text");
    expect(firstName.autocomplete).toBe("given-name");
    // Design §3.1 rule 1's cross-check has nothing to flag here, which is
    // the document's own claim: "Greenhouse's core fields carry
    // `aria-label` values that match their visible labels exactly."
    expect(firstName.accessibleName).toBe("First Name");
    expect(byDomId(greenhouse, "phone").kind).toBe("tel");
  });

  it("Greenhouse: the nine aria-hidden validation decoys are NOT in the inventory", async () => {
    const greenhouse = extracted.get("greenhouse");
    if (!greenhouse) throw new Error("greenhouse not extracted");
    // Positive control: the fixture really does ship them -- nine
    // `<input required tabindex="-1" aria-hidden="true">`, one per
    // react-select combobox that is itself required. Without this line
    // the assertion below passes on a page that never had any.
    await page.goto(server.urlFor(CAPTURED_FORMS.greenhouse));
    expect(await page.locator('input[aria-hidden="true"][required]').count()).toBe(9);
    // None of them reaches the inventory: an unlabelled required text box
    // is exactly the shape that stops the user for a question that does
    // not exist.
    const anonymousRequired = greenhouse.inventory.controls.filter(
      (control) => control.kind === "text" && control.visibleLabel === "",
    );
    expect(anonymousRequired).toHaveLength(0);
  });

  it("Greenhouse: the resume input is found even though it is visually hidden behind a button", () => {
    const greenhouse = extracted.get("greenhouse");
    if (!greenhouse) throw new Error("greenhouse not extracted");
    const resume = byDomId(greenhouse, "resume");
    expect(resume.kind).toBe("file");
    // The nearest `<label for="resume">` says "Attach" -- it labels the
    // BUTTON. The field's own heading is the group label, which is what
    // the ladder's wrapper rung picks up.
    expect(resume.visibleLabel).toBe("Resume/CV");
    expect(resume.accept).toContain(".pdf");
  });

  it("Greenhouse: a combobox is carried with NO options, because its options are not in the DOM", () => {
    const greenhouse = extracted.get("greenhouse");
    if (!greenhouse) throw new Error("greenhouse not extracted");
    const sponsorship = byLabelContaining(greenhouse, "Visa Sponsorship");
    expect(sponsorship.kind).toBe("combobox");
    expect(sponsorship.required).toBe(true);
    // Design §3.1 names this: "comboboxes whose options are not even in
    // the inventory". react-select renders the flyout on demand, and
    // opening it is an interaction, which is child #5's half.
    expect(sponsorship.options).toBeUndefined();
  });

  it("Lever: a required field with NO required attribute is caught by its label marker", () => {
    const lever = extracted.get("lever");
    if (!lever) throw new Error("lever not extracted");
    const resume = byDomName(lever, "resume");
    expect(resume.kind).toBe("file");
    expect(resume.required).toBe(true);
    expect(resume.visibleLabel).toContain("Resume/CV");
  });

  it("Lever: the custom-question card is one radio group with its question as the label", () => {
    const lever = extracted.get("lever");
    if (!lever) throw new Error("lever not extracted");
    const card = lever.inventory.controls.find((control) => control.kind === "radio_group");
    expect(card).toBeDefined();
    if (!card) return;
    expect(card.visibleLabel).toContain("night shift");
    expect(card.required).toBe(true);
    expect(card.options?.map((option) => option.value)).toEqual(["Yes", "No"]);
    expect(card.options?.map((option) => option.label)).toEqual(["Yes", "No"]);
  });

  it("Lever: the nine same-named pronoun checkboxes are ONE control, and the text box beside them is not folded in", () => {
    const lever = extracted.get("lever");
    if (!lever) throw new Error("lever not extracted");
    const pronouns = byDomName(lever, "pronouns");
    expect(pronouns.kind).toBe("multi_select");
    expect(pronouns.options?.length).toBeGreaterThanOrEqual(9);
    expect(pronouns.options?.map((option) => option.label)).toContain("They/them");
    // `customPronounsTextField` is `<input type="text" name="pronouns">`
    // in the same form. It is display:none in the fixture's initial state
    // so it is correctly absent -- but if it were visible, the (form,
    // name, TYPE) key is what keeps it out of the checkbox group.
    expect(
      lever.inventory.controls.filter((control) => control.domName === "pronouns"),
    ).toHaveLength(1);
  });

  it("Lever: a field wrapper holding TWO fields labels neither of them from the other", () => {
    const lever = extracted.get("lever");
    if (!lever) throw new Error("lever not extracted");
    // Measured: Lever's pronouns `li.application-question` holds the
    // nine-checkbox `pronouns` group AND a separate `customPronounsOption`
    // checkbox whose own question is "Custom". The wrapper rung is
    // guarded by "this wrapper holds exactly this group and nothing
    // else", so it declines to label either of them from the card.
    const custom = byDomId(lever, "customPronounsOption");
    expect(custom.kind).toBe("checkbox");
    expect(custom.visibleLabel).toBe("Custom");
    // The cost of the guard, recorded rather than hidden: the pronouns
    // group itself comes out UNLABELLED, because every rung that could
    // have named it is blocked by the same ambiguity. That is the safe
    // direction -- fields/plan.ts asks about a control it cannot read --
    // and it is the honest state of this extractor today. A later ticket
    // that teaches the ladder to split an ambiguous wrapper should expect
    // this assertion to change, deliberately.
    expect(byDomName(lever, "pronouns").visibleLabel).toBe("");
  });

  it("Lever: its fourteen hidden bookkeeping inputs are dropped, and the hCaptcha field is not", () => {
    const lever = extracted.get("lever");
    if (!lever) throw new Error("lever not extracted");
    const names = lever.inventory.controls.map((control) => control.domName);
    for (const hidden of [
      "accountId",
      "origin",
      "referer",
      "timezone",
      "source",
      "resumeStorageId",
    ]) {
      expect(names, hidden).not.toContain(hidden);
    }
    const botCheck = byDomName(lever, "h-captcha-response");
    expect(botCheck.kind).toBe("bot_check");
  });

  it("Ashby: the form has NO <form> element at all, and is still read", async () => {
    await page.goto(server.urlFor(CAPTURED_FORMS.ashby));
    expect(await page.locator("form").count()).toBe(0);
    const ashby = extracted.get("ashby");
    if (!ashby) throw new Error("ashby not extracted");
    expect(ashby.inventory.controls.length).toBeGreaterThan(10);
    expect(byDomId(ashby, "_systemfield_name").visibleLabel).toBe("Full Name");
  });

  it("Ashby: a label whose `for` names no element is still found, through the field wrapper", () => {
    const ashby = extracted.get("ashby");
    if (!ashby) throw new Error("ashby not extracted");
    // `<label for="790b5934-...">` over an `<input name="790b5934-...">`
    // with no id: id association resolves to nothing, so the wrapper rung
    // is the only one that finds this question.
    const sponsorship = byLabelContaining(ashby, "sponsor an immigration");
    expect(sponsorship.kind).toBe("checkbox");
    expect(sponsorship.domId).toBeUndefined();
  });

  it("Ashby: the autofill dropzone is excluded, so exactly one file control is the resume", () => {
    const ashby = extracted.get("ashby");
    if (!ashby) throw new Error("ashby not extracted");
    const files = ashby.inventory.controls.filter((control) => control.kind === "file");
    expect(files).toHaveLength(1);
    expect(files[0].domId).toBe("_systemfield_resume");
    expect(files[0].visibleLabel).toBe("Resume");
  });

  it("the reCAPTCHA field is found on Greenhouse and Ashby even though it lives OUTSIDE the form", () => {
    // Measured: both vendors append `<textarea name="g-recaptcha-response">`
    // to the body, not to the form. Scoping the sweep to the form root
    // would mean the plan never meets a bot check on two of three vendors.
    for (const name of ["greenhouse", "ashby"]) {
      const result = extracted.get(name);
      if (!result) throw new Error(`${name} not extracted`);
      const botChecks = result.inventory.controls.filter((control) => control.kind === "bot_check");
      expect(botChecks.length, name).toBe(1);
      expect(botChecks[0].domName, name).toBe("g-recaptcha-response");
    }
  });

  it("every control on all three real forms re-resolves cleanly -- the identity check has no false positives", async () => {
    // The counterweight to the identity check: a rule that stops the job
    // is only useful if it does not stop a job that is fine. 58 controls
    // across three real vendor forms, every one re-resolved from its
    // handle, including each option of every radio and checkbox group.
    let checked = 0;
    for (const [name, route] of Object.entries(CAPTURED_FORMS)) {
      await page.goto(server.urlFor(route));
      const result = extracted.get(name);
      const adapter = adapters.get(name);
      if (!result || !adapter) throw new Error(`${name} not extracted`);
      for (const control of result.inventory.controls) {
        const handle = result.handles.get(control.controlId);
        if (!handle) throw new Error(`${name}: no handle for ${control.controlId}`);
        for (const member of handle.members) {
          const locator = await resolveControl(
            page,
            result.handles,
            control.controlId,
            handle.members.length > 1 ? (member.optionValue ?? undefined) : undefined,
          );
          expect(await locator.count(), `${name} ${control.controlId}`).toBe(1);
          checked++;
        }
      }
    }
    expect(checked).toBeGreaterThan(50);
  });

  it("a text control re-resolves after a fill THAT REWROTE ITS value ATTRIBUTE -- React 18 does this", async () => {
    // THE SECOND BLOCKER THIS TICKET HAD, and the reason this test is
    // written the way it is rather than the obvious way.
    //
    // The first version of the identity check compared `value` on every
    // control, reasoning that typing moves the PROPERTY and leaves the
    // ATTRIBUTE alone. True of a static page -- and the committed
    // fixtures are static, with every script sanitised out, so the test
    // written to prove it passed while the production path failed.
    //
    // React 18 syncs the `value` attribute of a controlled input on every
    // re-render, and Greenhouse and Ashby are React. This ticket's
    // reviewer measured it against this repo's own react-dom@18.3.1: fill
    // a controlled `<input name="first_name">` whose fingerprint recorded
    // `value: ""`, and the attribute reads "Nicole" on the way back out.
    // Child #5's read-back would then have failed CLOSED on every
    // application to those two vendors.
    //
    // The suite carries no React runtime and does not need one: the sync
    // is the measured fact, and what has to be pinned here is the RULE.
    // So the attribute is rewritten explicitly, which is what React's
    // sync does, on the real Greenhouse first-name field.
    await page.goto(server.urlFor(CAPTURED_FORMS.greenhouse));
    const greenhouse = extracted.get("greenhouse");
    if (!greenhouse) throw new Error("greenhouse not extracted");
    const firstName = byDomId(greenhouse, "first_name");
    expect(firstName.kind).toBe("text");
    const locator = await resolveControl(page, greenhouse.handles, firstName.controlId);
    await locator.fill("Nicole");
    // Mimic React's attribute sync, and prove it really happened.
    await page.evaluate("document.querySelector('#first_name').setAttribute('value', 'Nicole')");
    expect(await locator.getAttribute("value")).toBe("Nicole");
    const recorded = greenhouse.handles.get(firstName.controlId)?.members[0].fingerprint;
    expect(recorded?.optionValue).not.toBe("Nicole");

    // Must NOT throw: on a text-like control the value attribute
    // distinguishes nothing real, so it is not compared.
    const again = await resolveControl(page, greenhouse.handles, firstName.controlId);
    expect(await again.inputValue()).toBe("Nicole");
    expect(await again.getAttribute("name")).toBe(firstName.domName ?? null);
  });

  it("layer 1 against a live page: policy and apply-form resolution, end to end", async () => {
    for (const [name, route] of Object.entries(CAPTURED_FORMS)) {
      await page.goto(server.urlFor(route));
      const context = await readAtsContext(page);
      expect(context.resolution.vendor, name).toBe(name);
      // The apply form is the page we are already on for all three
      // fixtures -- child #1 captured the apply pages, not the postings.
      expect(context.applyForm, name).toEqual({ kind: "already-here" });
      // THE TABLE AFTER `fbf4c11` (2026-12-30). This asserted
      // `prepare_only` until then -- §7.3's cautious default, "every
      // measured ATS ships an invisible bot check, so ApplyBot prepares
      // and hands the submit back, whatever the user's mode". Nicole
      // reversed that posture, so a recognised vendor answers `automate`
      // and what a job actually does is decided by the user's own
      // submission mode and by `userPresence`, not here.
      expect(context.policy.policy, name).toBe("automate");
      expect(context.probe.fieldCount, name).toBeGreaterThan(5);
    }
  });

  it("finds Lever's list-backed location box ON THE CAPTURED FORM, and flags nothing else", () => {
    /**
     * TICKET `20576dc`, AND THIS IS THE ASSERTION THAT MATTERS MOST TO IT.
     *
     * The defect it fixes was invisible to every existing test because the
     * hand-written fixture that reproduces the widget's BEHAVIOUR is, by
     * construction, something we wrote -- so a detection rule tuned to it
     * would pass while failing on the real page. This runs against the
     * CAPTURED Lever form: real markup, captured from a live posting, and
     * the same markup Nicole's own application was filled against.
     *
     * It also pins the blast radius in the direction that costs users
     * something. A false POSITIVE here turns an ordinary text box into a
     * question the user has to answer by hand, on every application, so
     * "and flags nothing else" is half the test rather than a flourish.
     */
    const lever = extracted.get("lever");
    if (lever === undefined) throw new Error("the captured Lever form was not extracted");

    const flagged = lever.inventory.controls.filter(
      (control) => control.optionsAreFetched === true,
    );
    expect(flagged).toHaveLength(1);
    expect(flagged[0].visibleLabel.trim().startsWith("Current location")).toBe(true);
    // Classified as a CHOICE, which is what makes fields/plan.ts ask for it
    // instead of typing a stored string into it.
    expect(flagged[0].kind).toBe("combobox");
    // And its options are genuinely absent at extraction time -- they do
    // not exist in the page until the widget has been typed into.
    expect(flagged[0].options).toBeUndefined();

    // The other two captured vendors declare no such control, so nothing
    // on them may be flagged.
    for (const name of ["greenhouse", "ashby"] as const) {
      const other = extracted.get(name);
      if (other === undefined) continue;
      expect(
        other.inventory.controls.filter((control) => control.optionsAreFetched === true),
        name,
      ).toHaveLength(0);
    }
  });

  it("the inventory carries ONLY the fields design §3 lists -- no HTML, no scripts, no page prose", () => {
    const allowed = new Set([
      "controlId",
      "kind",
      "required",
      "visibleLabel",
      "accessibleName",
      "options",
      "maxLength",
      "accept",
      "preChecked",
      "domId",
      "domName",
      "autocomplete",
      // Ticket `20576dc`. A boolean the VENDOR ADAPTER declares, not
      // anything read off the element -- it says this control's options
      // do not exist until it has been typed into. It carries no page
      // text, which is what this allowlist is actually guarding.
      "optionsAreFetched",
    ]);
    for (const [name, result] of extracted) {
      expect(Object.keys(result.inventory).sort(), name).toEqual(["controls", "vendor"]);
      for (const control of result.inventory.controls) {
        for (const key of Object.keys(control)) {
          expect(allowed.has(key), `${name}: unexpected inventory field ${key}`).toBe(true);
        }
        for (const option of control.options ?? []) {
          expect(Object.keys(option).sort()).toEqual(["label", "value"]);
        }
      }
      const serialised = JSON.stringify(result.inventory);
      for (const markup of ["<div", "<span", "<script", "<input", "class=", "style="]) {
        expect(serialised.includes(markup), `${name} leaked ${markup}`).toBe(false);
      }
    }
  });

  it("page prose does not reach the inventory, on any of the three", () => {
    // One string per fixture that a naive reader WOULD pick up -- each is
    // the posting's own title, rendered prominently on the page and
    // present in the HTML, and none of them is a field label.
    const prose: Record<string, string> = {
      greenhouse: "Account Executive",
      lever: "Senior Technical Program Manager",
      ashby: "Americas Workplace Lead",
    };
    for (const [name, needle] of Object.entries(prose)) {
      const result = extracted.get(name);
      if (!result) throw new Error(`${name} not extracted`);
      const html = readFileSync(path.join(FIXTURES_DIR, capturedRoute(name)), "utf8");
      // Positive control: the string really is on the page we read.
      expect(html.includes(needle), `${name} control string missing from the fixture`).toBe(true);
      expect(JSON.stringify(result.inventory).includes(needle), name).toBe(false);
    }
  });

  it("the inventory is small enough for layer 4 to be affordable (design §3, §3.2)", () => {
    // MEASURED on this commit, with design §3.2's own 4-chars/token unit,
    // against the serialised layer-4 payload that fields/mapper.ts
    // actually sends (`buildMapperPayload`), not against this inventory
    // object:
    //
    //   greenhouse   36,005 raw -> 1,147 sent   (31x)
    //   lever       182,104 raw ->   549 sent  (332x)
    //   ashby        11,446 raw ->   954 sent   (12x)
    //
    // Design §3.2 assumes "the inventory sent to layer 4 is 800 tokens,
    // not the 511/640 measured: the measured figures are the control list
    // alone, and the sent payload adds the controlIds and a little
    // framing." Our mean sent payload is 883, which is that assumption
    // within about ten percent -- and the 511/640 figures reconcile too:
    // the label-and-id CONTENT alone measures 484 (Greenhouse) and 466
    // (Ashby). The cost model in §3.2 therefore stands as written.
    //
    // The bounds below are deliberately loose. The point is the ORDER OF
    // MAGNITUDE -- a reader that started including markup, option lists
    // from an opened flyout, or page prose would blow through them -- not
    // a byte count that a vendor rewording one question would break.
    const budgets: Record<string, number> = { greenhouse: 1_500, lever: 900, ashby: 1_300 };
    for (const [name, result] of extracted) {
      const sent = approxTokens(JSON.stringify(buildMapperPayload(result.inventory)));
      expect(sent, `${name} sent payload`).toBeLessThan(budgets[name]);
      expect(sent, `${name} sent payload`).toBeGreaterThan(200);

      const raw = readFileSync(path.join(FIXTURES_DIR, capturedRoute(name)), "utf8");
      expect(approxTokens(raw) / sent, `${name} reduction`).toBeGreaterThan(10);
    }
  });

  // ------------------------------------------------------------------------
  // Ticket 9e2933a: the option-value fallback is applied on BOTH sides of
  // the comparison, and an ambiguous key is refused rather than guessed.
  //
  // `optionsFor` publishes `options[].value` with `?? "on"` applied, and
  // the plan carries that published string back as the option it chose.
  // The handle member kept the RAW attribute, so the lookup compared
  // `null` against `"on"` and failed UNCONDITIONALLY on every value-less
  // control of the one vendor that ships them. Both halves below are
  // measured against the committed `ashby.html` capture, because the
  // capture is the evidence: a fixture written here would only prove this
  // ticket agrees with itself.
  // ------------------------------------------------------------------------

  it("THE MEASUREMENT: ashby's real controls are value-less and lever's are not", () => {
    // The precondition every assertion below rests on, asserted rather
    // than assumed -- and asserted with its own positive control, since a
    // capture that stopped containing value-less controls would make the
    // rest of these tests pass by being vacuous.
    const ashby = extracted.get("ashby");
    const lever = extracted.get("lever");
    if (!ashby || !lever) throw new Error("not extracted");

    const optionMembers = (result: ExtractedInventory) =>
      result.inventory.controls
        .filter((control) => OPERABLE_OPTION_KINDS.has(control.kind))
        .flatMap((control) => result.handles.get(control.controlId)?.members ?? []);

    // Fourteen on this capture: the five-option pronoun group plus nine
    // lone value-less checkboxes.
    const ashbyMembers = optionMembers(ashby);
    expect(ashbyMembers.length).toBeGreaterThanOrEqual(14);
    // EVERY option-bearing member on the real Ashby capture carries no
    // `value` attribute at all.
    expect(ashbyMembers.every((member) => member.optionValue === null)).toBe(true);
    // The positive control, in the capture itself rather than in the
    // inventory: inputs elsewhere in that same file DO carry a value, so
    // the reader is not simply blind to the attribute.
    const ashbyHtml = readFileSync(path.join(FIXTURES_DIR, capturedRoute("ashby")), "utf8");
    expect(ashbyHtml.includes('value="')).toBe(true);

    const leverMembers = optionMembers(lever);
    expect(leverMembers.length).toBeGreaterThan(5);
    expect(leverMembers.every((member) => member.optionValue !== null)).toBe(true);
  });

  it("A VALUE-LESS OPTION RESOLVES BY THE KEY THE INVENTORY PUBLISHED -- the half that was unconditionally broken", async () => {
    // Before the fix every one of these threw
    // `ControlUniquenessError: control ctl-N has no option "on"`, because
    // the member's raw `null` was compared against the published `"on"`.
    // Nine real Ashby controls on this capture are a LONE value-less
    // checkbox: the office-days attestation, the "sponsor an immigration
    // case" question and the seven "how did you hear about us" boxes.
    //
    // WHAT THIS IS AND IS NOT EVIDENCE OF -- corrected after this ticket's
    // `fable` review, which measured both halves of the claim that stood
    // here ("every one of them is a control the plan fills") and found it
    // false in two separate ways. Neither changes the fix; both change
    // what may be quoted from this test.
    //
    //  1. A LONE CHECKBOX IS NOT FILLED THROUGH THE KEY LOOKUP AT ALL.
    //     `fields/plan.ts:807` gives one a `{kind: "boolean"}` value, and
    //     `applyValue`'s boolean case calls `handleFor` with NO option
    //     argument -- so `resolveControl`'s option lookup is never reached
    //     for this shape in production. These nine were broken for a
    //     DIRECT `resolveControl(..., publishedKey)` call, which is the
    //     seam `exactOptionMatch`, `yearsOfExperienceFill` and
    //     `skillRatingFill` reach through when a control's published
    //     option is the answer -- not for the boolean path.
    //  2. THE PLANNER FILLS NONE OF THE NINE ON THIS CAPTURE. Every one is
    //     `skip`/`unclaimed_optional`, the sponsorship question included:
    //     `fields/structural.ts:132`'s phrases ("sponsorship", "sponsor
    //     you", "require a visa", "visa support") do not match Ashby's
    //     "sponsor an immigration case". That is a pre-existing vocabulary
    //     gap, filed separately by the review, and out of 9e2933a's scope.
    //
    // So what this test pins is the RESOLUTION CONTRACT -- a control whose
    // published key is `"on"` can be addressed by `"on"` -- on nine real
    // instances of the shape. It does not claim those nine were a live
    // fill failure.
    await page.goto(server.urlFor(CAPTURED_FORMS.ashby));
    const ashby = extracted.get("ashby");
    if (!ashby) throw new Error("ashby not extracted");

    let resolved = 0;
    for (const control of ashby.inventory.controls) {
      const handle = ashby.handles.get(control.controlId);
      if (!handle || handle.members.length !== 1) continue;
      if (handle.members[0].optionValue !== null) continue;
      if (!OPERABLE_OPTION_KINDS.has(control.kind)) continue;
      // UNVALUED_OPTION_SUBMITS is what `optionsFor` publishes for this
      // member, so it is exactly what a plan built from this inventory
      // carries back.
      const locator = await resolveControl(
        page,
        ashby.handles,
        control.controlId,
        UNVALUED_OPTION_SUBMITS,
      );
      expect(await locator.count(), control.controlId).toBe(1);
      // The same element the no-option-given call reaches: addressing by
      // the published key must not move the target.
      //
      // NOT THE LOAD-BEARING ASSERTION, and the review asked for that to
      // be said so nobody mistakes it for one. These are one-member
      // handles, so both calls select the same member by construction, and
      // for `ctl-8`/`ctl-9` -- which carry no `id` -- the comparison is
      // `null === null`. What actually carries this test is `count() === 1`
      // above plus `assertHandleIdentity`, which `resolveControl` runs
      // itself and which throws rather than returning.
      const bare = await resolveControl(page, ashby.handles, control.controlId);
      expect(await locator.getAttribute("id"), control.controlId).toBe(
        await bare.getAttribute("id"),
      );
      resolved++;
    }
    // The count is the test. Nothing here can pass vacuously.
    expect(resolved, "lone value-less ashby controls").toBeGreaterThanOrEqual(9);
  });

  it("AN AMBIGUOUS KEY IS REFUSED, NAMING THE REAL REASON -- ashby's real five-option pronoun question", async () => {
    // The other half, and the reason "apply the fallback on both sides"
    // is not sufficient on its own: the fallback is NOT INJECTIVE. All
    // five options on this real control publish the key "on", so a `find`
    // would hand back the FIRST member for every one of them and ApplyBot
    // would tick "He/Him" for a user whose stored answer is "She/Her" --
    // with read-back resolving the same wrong element and confirming it.
    await page.goto(server.urlFor(CAPTURED_FORMS.ashby));
    const ashby = extracted.get("ashby");
    if (!ashby) throw new Error("ashby not extracted");
    const pronouns = byLabelContaining(ashby, "pronouns");
    expect(pronouns.kind).toBe("radio_group");
    expect(pronouns.options?.map((option) => option.value)).toEqual(["on", "on", "on", "on", "on"]);
    expect(pronouns.options?.map((option) => option.label)).toEqual([
      "He/Him",
      "She/Her",
      "They/Them",
      "Prefer not to say",
      "Not represented here",
    ]);

    // Every published option on this control is the same key, so every
    // one of them must refuse -- including the first, which is the one a
    // `find` would have silently returned.
    for (const option of pronouns.options ?? []) {
      const attempt = resolveControl(page, ashby.handles, pronouns.controlId, option.value);
      await expect(attempt).rejects.toBeInstanceOf(ControlUniquenessError);
      // THE REASON, not merely a failure. "has no option" was the wrong
      // sentence: the control has five of them.
      await expect(attempt).rejects.toThrow(/5 options that all carry the value "on"/);
      await expect(attempt).rejects.toThrow(/none of them has a `value` attribute/);
      await expect(attempt).rejects.not.toThrow(/has no option/);
    }
  });

  it("every published option on lever resolves to exactly one element -- no regression where values are real", async () => {
    // The counterweight. Lever's thirteen real option members all carry a
    // genuine `value`, so the fallback never applies and the uniqueness
    // rule must not fire: a refusal that stops a form that is fine is the
    // same outage in the other direction.
    await page.goto(server.urlFor(CAPTURED_FORMS.lever));
    const lever = extracted.get("lever");
    if (!lever) throw new Error("lever not extracted");
    let resolved = 0;
    for (const control of lever.inventory.controls) {
      for (const option of control.options ?? []) {
        if (!OPTION_KINDS.has(control.kind)) continue;
        const locator = await resolveControl(page, lever.handles, control.controlId, option.value);
        expect(await locator.count(), `${control.controlId} ${option.value}`).toBe(1);
        resolved++;
      }
    }
    expect(resolved, "lever option members").toBeGreaterThanOrEqual(12);
    // And a value lever does NOT have still fails with the sentence that
    // is true of it -- the "has no option" message is still correct for
    // the case it was written for.
    const nightShift = byLabelContaining(lever, "night shift");
    await expect(resolveControl(page, lever.handles, nightShift.controlId, "on")).rejects.toThrow(
      /has no option "on"/,
    );
  });

  it("greenhouse has no option control at all, so neither half of this reaches it", () => {
    const greenhouse = extracted.get("greenhouse");
    if (!greenhouse) throw new Error("greenhouse not extracted");
    expect(
      greenhouse.inventory.controls.filter((control) => OPTION_KINDS.has(control.kind)),
    ).toEqual([]);
    expect(greenhouse.inventory.controls.length).toBeGreaterThan(10);
  });

  it("two options sharing a REAL value are refused too -- the shape neither path guarded", async () => {
    // No committed capture has this shape, and it is legal markup: two
    // options that post the same value are genuinely indistinguishable
    // even though neither is value-less. The old `find` returned the
    // first of them silently. Written with `setContent` rather than a new
    // fixture file, exactly as the shift tests in the describe below are.
    const other = await browser.newPage();
    try {
      await other.setContent(
        '<form id="f"><fieldset><legend>Pick one</legend>' +
          '<label><input type="radio" name="dup" value="same"> First</label>' +
          '<label><input type="radio" name="dup" value="same"> Second</label>' +
          '<label><input type="radio" name="dup" value="other"> Third</label></fieldset></form>',
      );
      const fresh = await readFieldInventory(other, genericAdapter);
      const group = byDomName(fresh, "dup");
      expect(group.options?.map((option) => option.value)).toEqual(["same", "same", "other"]);
      await expect(resolveControl(other, fresh.handles, group.controlId, "same")).rejects.toThrow(
        /2 options that all carry the value "same"/,
      );
      // ...and the unambiguous one on the SAME control still resolves.
      expect(
        await (await resolveControl(other, fresh.handles, group.controlId, "other")).count(),
      ).toBe(1);
    } finally {
      await other.close();
    }
  });
});

describe("ApplyBot inventory: duplicate page ids never collapse two controls (design §3 layer 2)", () => {
  let browser: Browser;
  let server: ApplyBotFormFixtureServer;
  let page: Page;
  let result: ExtractedInventory;

  beforeAll(async () => {
    browser = await chromium.launch({ headless: true });
    server = await startApplyBotFormFixtureServer();
    page = await browser.newPage();
    await page.goto(server.urlFor(EDGE_CASE_FORMS.duplicateIds));
    result = await readFieldInventory(page, genericAdapter);
  }, 120_000);

  afterAll(async () => {
    await page?.close();
    await browser?.close();
    await server?.close();
  });

  it("the fixture really does ship duplicate ids -- the positive control for everything below", async () => {
    for (const id of ["email", "salary", "country", "yes", "no"]) {
      expect(await page.locator(`[id="${id}"]`).count(), id).toBe(2);
    }
    // And the browser's own association really is poisoned: both labels
    // for `salary` point at the FIRST salary input, so the second input
    // has no label of its own by id.
    const labelsOnFirst = await page.evaluate(
      "document.querySelectorAll('[id=\"salary\"]')[0].labels.length",
    );
    const labelsOnSecond = await page.evaluate(
      "document.querySelectorAll('[id=\"salary\"]')[1].labels.length",
    );
    expect(labelsOnFirst).toBe(2);
    expect(labelsOnSecond).toBe(0);
  });

  it("every duplicated id yields TWO controls with different controlIds", () => {
    const controls = result.inventory.controls;
    expect(controls.filter((control) => control.domId === "email")).toHaveLength(2);
    expect(controls.filter((control) => control.domId === "salary")).toHaveLength(2);
    expect(controls.filter((control) => control.domId === "country")).toHaveLength(2);
    const ids = controls.map((control) => control.controlId);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("THE FAILURE THIS TICKET EXISTS FOR: each control keeps its OWN question", () => {
    // With the browser's id association poisoned, a reader that trusts
    // `label[for]` labels BOTH salary boxes "Desired base salary (USD)".
    // The user's desired figure then goes into the box the employer reads
    // as their current salary, and nothing downstream can see it:
    // read-back verifies the write, not the target.
    expect(byDomName(result, "desired_salary").visibleLabel).toBe("Desired base salary (USD)");
    expect(byDomName(result, "current_salary").visibleLabel).toBe("Current base salary (USD)");
    expect(byDomName(result, "applicant_email").visibleLabel).toBe("Email");
    expect(byDomName(result, "emergency_email").visibleLabel).toBe("Emergency contact email");
    expect(byDomName(result, "work_country").visibleLabel).toBe("Country you will work from");
    expect(byDomName(result, "citizenship_country").visibleLabel).toBe("Country of citizenship");
  });

  it("each handle reaches the element it claims, proven by a per-element canary", async () => {
    const expected: Record<string, string> = {
      applicant_email: "applicant-email",
      emergency_email: "emergency-email",
      desired_salary: "desired-salary",
      current_salary: "current-salary",
      work_country: "work-country",
      citizenship_country: "citizenship-country",
    };
    for (const [name, canary] of Object.entries(expected)) {
      const control = byDomName(result, name);
      const locator = await resolveControl(page, result.handles, control.controlId);
      expect(await locator.count(), name).toBe(1);
      expect(await locator.getAttribute("data-canary"), name).toBe(canary);
    }
  });

  it("the two duplicated selects keep their OWN option lists", () => {
    expect(byDomName(result, "work_country").options?.map((option) => option.value)).toEqual([
      "",
      "US",
      "CA",
    ]);
    expect(byDomName(result, "citizenship_country").options?.map((option) => option.value)).toEqual(
      ["", "DE", "JP"],
    );
  });

  it("duplicated OPTION ids do not cross-label the two radio groups", () => {
    // Both groups' options are `id="yes"` / `id="no"`, so option labels
    // cannot come from id association either.
    const workAuth = byDomName(result, "work_auth");
    const felony = byDomName(result, "felony");
    expect(workAuth.kind).toBe("radio_group");
    expect(workAuth.visibleLabel).toContain("authorised to work");
    expect(workAuth.options?.map((option) => option.label)).toEqual(["Yes", "No"]);
    expect(felony.visibleLabel).toContain("felony");
    expect(felony.options?.map((option) => option.label)).toEqual(["Yes", "No"]);
    // Four radio elements, two controls, four distinct handle members.
    const selectors = [workAuth, felony].flatMap(
      (control) =>
        result.handles.get(control.controlId)?.members.map((member) => member.selector) ?? [],
    );
    expect(selectors).toHaveLength(4);
    expect(new Set(selectors).size).toBe(4);
  });

  it("resolving an unknown control, or an unknown option, is a hard failure", async () => {
    await expect(resolveControl(page, result.handles, "ctl-999")).rejects.toBeInstanceOf(
      ControlUniquenessError,
    );
    const workAuth = byDomName(result, "work_auth");
    await expect(resolveControl(page, result.handles, workAuth.controlId, "Maybe")).rejects.toThrow(
      /has no option/,
    );
  });

  it("A LATE-RENDERED QUESTION SHIFTS EVERY HANDLE BY ONE WRAPPER, and that is caught", async () => {
    // THE DEFECT THIS TEST EXISTS FOR, found by this ticket's adversarial
    // review. A `:nth-child` path is positional. Insert a node BETWEEN
    // two identically-shaped field wrappers -- a conditional question
    // appearing, which Greenhouse and Ashby both do -- and every later
    // path still matches EXACTLY ONE element: the wrong one, shifted by
    // one wrapper. A `count === 1` check passes it, read-back then
    // confirms the write, and the user's answer is in the wrong box with
    // nothing in the system able to see it.
    const other = await browser.newPage();
    try {
      await other.goto(server.urlFor(EDGE_CASE_FORMS.duplicateIds));
      const fresh = await readFieldInventory(other, genericAdapter);
      const email = byDomName(fresh, "applicant_email");
      const selector = fresh.handles.get(email.controlId)?.members[0].selector;
      expect(selector).toBeDefined();
      if (!selector) return;

      // Sanity first: the handle reaches the right element right now.
      expect(
        await (await resolveControl(other, fresh.handles, email.controlId)).getAttribute(
          "data-canary",
        ),
      ).toBe("applicant-email");

      // A conditional question renders between the heading and the first
      // field, exactly the shape of a real "why do you want this job?"
      // follow-up, with the same wrapper markup as its neighbours.
      await other.evaluate(
        'document.querySelector(\'#application-form section h2\').insertAdjacentHTML(\'afterend\', \'<div class="field"><label for="why">Why do you want this job?</label><input type="text" id="why" name="why" data-canary="why-this-job"></div>\')',
      );

      // CARDINALITY STILL PASSES -- this is the whole point. The stored
      // path resolves to one element, and that element is the new box.
      expect(await other.locator(selector).count()).toBe(1);
      expect(await other.locator(selector).getAttribute("data-canary")).toBe("why-this-job");

      // IDENTITY DOES NOT. The fingerprint recorded at extraction says
      // this path pointed at `applicant_email`; it now points at `why`.
      await expect(resolveControl(other, fresh.handles, email.controlId)).rejects.toThrow(
        ControlUniquenessError,
      );
      await expect(resolveControl(other, fresh.handles, email.controlId)).rejects.toThrow(
        /DIFFERENT element/,
      );
    } finally {
      await other.close();
    }
  });

  it("the shift lands the NEXT control on its neighbour, and that is caught too", async () => {
    // The reviewer's second row: with everything shifted by one wrapper,
    // `current_salary` resolves to the `desired_salary` box -- the two
    // fields whose confusion this fixture exists to make concrete. Both
    // are `<input type="number">` with the same duplicated `id`, so the
    // `name` is the only one of the five fingerprint fields that
    // separates them. It is enough.
    const other = await browser.newPage();
    try {
      await other.goto(server.urlFor(EDGE_CASE_FORMS.duplicateIds));
      const fresh = await readFieldInventory(other, genericAdapter);
      const desired = byDomName(fresh, "desired_salary");
      const desiredSelector = fresh.handles.get(desired.controlId)?.members[0].selector;
      expect(desiredSelector).toBeDefined();
      if (!desiredSelector) return;

      await other.evaluate(
        'document.querySelector(\'#application-form section h2\').insertAdjacentHTML(\'afterend\', \'<div class="field"><label for="why">Why do you want this job?</label><input type="text" id="why" name="why" data-canary="why-this-job"></div>\')',
      );
      // The desired-salary path now points at the box that WAS the email
      // field's neighbour -- one wrapper along, same shape.
      expect(await other.locator(desiredSelector).count()).toBe(1);
      expect(await other.locator(desiredSelector).getAttribute("data-canary")).toBe(
        "applicant-email",
      );
      await expect(resolveControl(other, fresh.handles, desired.controlId)).rejects.toThrow(
        /name "applicant_email" \(expected "desired_salary"\)/,
      );
    } finally {
      await other.close();
    }
  });

  it("a shift between two UNNAMED controls is caught by the type alone", async () => {
    // The narrowest case the fingerprint covers, and the one the rest of
    // this file cannot reach: both controls have no id, no name and no
    // value, so `name` and `id` are null on either side of the shift and
    // only `type` separates them. Found by mutation -- dropping the type
    // comparison survived every other test here.
    //
    // Written with `setContent` rather than as a committed fixture on
    // purpose: it is a two-control probe of one mechanism, not a page
    // shape any vendor ships, so it belongs beside the assertion rather
    // than in the vendor/edge-case catalogue child #1 curates.
    const other = await browser.newPage();
    try {
      await other.setContent(
        '<form id="f"><div class="field"><label>Notes</label><input></div>' +
          '<div class="field"><label>Agree</label><input type="checkbox"></div></form>',
      );
      const fresh = await readFieldInventory(other, genericAdapter);
      expect(fresh.inventory.controls.map((control) => control.kind)).toEqual(["text", "checkbox"]);
      const notes = fresh.inventory.controls[0];
      const selector = fresh.handles.get(notes.controlId)?.members[0].selector;
      expect(selector).toBeDefined();
      if (!selector) return;

      // A checkbox-shaped wrapper renders ahead of the text box.
      await other.evaluate(
        "document.querySelector('#f').insertAdjacentHTML('afterbegin', '<div class=\"field\"><label>Subscribe</label><input type=\"checkbox\"></div>')",
      );
      // Cardinality passes, and every attribute is null on both sides.
      expect(await other.locator(selector).count()).toBe(1);
      expect(await other.locator(selector).getAttribute("name")).toBeNull();
      expect(await other.locator(selector).getAttribute("id")).toBeNull();
      expect(await other.locator(selector).getAttribute("value")).toBeNull();
      // Only the type says this is now a different control.
      await expect(resolveControl(other, fresh.handles, notes.controlId)).rejects.toThrow(
        /type "checkbox" \(expected "text"\)/,
      );
    } finally {
      await other.close();
    }
  });

  it("a shift between two RADIO OPTIONS is caught by the value alone", async () => {
    // The other half of the value rule. `value` is not compared on a
    // text-like control (React 18 rewrites it -- see the fill test
    // above), and this is the case where it is the ONLY thing that
    // separates two elements: prepend an option to a radio group and the
    // "Yes" handle lands on the new option with the same `name`, the same
    // `type`, no `id` on either, and a different `value`.
    const other = await browser.newPage();
    try {
      await other.setContent(
        '<form id="f"><fieldset><legend>Are you authorised to work here?</legend>' +
          '<label><input type="radio" name="auth" value="Yes"> Yes</label>' +
          '<label><input type="radio" name="auth" value="No"> No</label></fieldset></form>',
      );
      const fresh = await readFieldInventory(other, genericAdapter);
      const group = byDomName(fresh, "auth");
      expect(group.kind).toBe("radio_group");
      expect(group.options?.map((option) => option.value)).toEqual(["Yes", "No"]);
      const yesSelector = fresh.handles
        .get(group.controlId)
        ?.members.find((member) => member.optionValue === "Yes")?.selector;
      expect(yesSelector).toBeDefined();
      if (!yesSelector) return;

      await other.evaluate(
        "document.querySelector('#f legend').insertAdjacentHTML('afterend', '<label><input type=\"radio\" name=\"auth\" value=\"Maybe\"> Maybe</label>')",
      );
      // Cardinality passes, and name/id/type are identical on both sides.
      expect(await other.locator(yesSelector).count()).toBe(1);
      expect(await other.locator(yesSelector).getAttribute("name")).toBe("auth");
      expect(await other.locator(yesSelector).getAttribute("id")).toBeNull();
      expect(await other.locator(yesSelector).getAttribute("type")).toBe("radio");
      // Only the value says the "Yes" handle is now pointing at "Maybe".
      await expect(resolveControl(other, fresh.handles, group.controlId, "Yes")).rejects.toThrow(
        /value "Maybe" \(expected "Yes"\)/,
      );
    } finally {
      await other.close();
    }
  });

  it("a shift between two CHECKBOX OPTIONS is caught by the value alone", async () => {
    // The checkbox half of the same rule, added at merge time by the PM.
    // Found by review: narrowing `comparesValue` to `radio` ALONE survived
    // the whole suite (90/90), because the radio test above was the only
    // thing exercising it. The checkbox half is load-bearing on real
    // forms -- Lever ships nine `name="pronouns"` boxes and Ashby's "how
    // did you hear about us" group is the same shape, and in both the
    // options share a name and carry no id, so `value` is the only field
    // that tells one from another.
    const other = await browser.newPage();
    try {
      await other.setContent(
        '<form id="f"><fieldset><legend>Pronouns</legend>' +
          '<label><input type="checkbox" name="pronouns" value="she/her"> she/her</label>' +
          '<label><input type="checkbox" name="pronouns" value="they/them"> they/them</label></fieldset></form>',
      );
      const fresh = await readFieldInventory(other, genericAdapter);
      const group = byDomName(fresh, "pronouns");
      expect(group.kind).toBe("multi_select");
      expect(group.options?.map((option) => option.value)).toEqual(["she/her", "they/them"]);
      const firstSelector = fresh.handles
        .get(group.controlId)
        ?.members.find((member) => member.optionValue === "she/her")?.selector;
      expect(firstSelector).toBeDefined();
      if (!firstSelector) return;

      await other.evaluate(
        "document.querySelector('#f legend').insertAdjacentHTML('afterend', '<label><input type=\"checkbox\" name=\"pronouns\" value=\"he/him\"> he/him</label>')",
      );
      // Cardinality passes, and name/id/type are identical on both sides --
      // the same trap as the radio case, on the other compared type.
      expect(await other.locator(firstSelector).count()).toBe(1);
      expect(await other.locator(firstSelector).getAttribute("name")).toBe("pronouns");
      expect(await other.locator(firstSelector).getAttribute("id")).toBeNull();
      expect(await other.locator(firstSelector).getAttribute("type")).toBe("checkbox");
      await expect(
        resolveControl(other, fresh.handles, group.controlId, "she/her"),
      ).rejects.toThrow(/value "he\/him" \(expected "she\/her"\)/);
    } finally {
      await other.close();
    }
  });

  it("a shift between two controls differing only by ID is caught by the id alone", async () => {
    // Two unnamed text boxes, told apart by nothing but their ids. Found
    // by review: dropping the id comparison passed the whole suite,
    // because every other shift scenario here differs by name or type.
    const other = await browser.newPage();
    try {
      await other.setContent(
        '<form id="f"><div class="field"><label for="alpha">Alpha</label>' +
          '<input type="text" id="alpha"></div>' +
          '<div class="field"><label for="beta">Beta</label>' +
          '<input type="text" id="beta"></div></form>',
      );
      const fresh = await readFieldInventory(other, genericAdapter);
      const alpha = byDomId(fresh, "alpha");
      expect(alpha.domName).toBeUndefined();
      const selector = fresh.handles.get(alpha.controlId)?.members[0].selector;
      expect(selector).toBeDefined();
      if (!selector) return;

      await other.evaluate(
        'document.querySelector(\'#f\').insertAdjacentHTML(\'afterbegin\', \'<div class="field"><label for="gamma">Gamma</label><input type="text" id="gamma"></div>\')',
      );
      expect(await other.locator(selector).count()).toBe(1);
      expect(await other.locator(selector).getAttribute("name")).toBeNull();
      expect(await other.locator(selector).getAttribute("type")).toBe("text");
      await expect(resolveControl(other, fresh.handles, alpha.controlId)).rejects.toThrow(
        /id "gamma" \(expected "alpha"\)/,
      );
    } finally {
      await other.close();
    }
  });

  it('an UNCHANGED `<input type="">` re-resolves -- the two sides normalise type identically', async () => {
    // An empty `type` attribute is falsy, not absent. The page records
    // `(getAttribute('type') || 'text')`; if the verifying side used `??`
    // instead it would compute "" against a fingerprint of "text" and
    // throw on a page that never changed at all. Measured by review.
    const other = await browser.newPage();
    try {
      await other.setContent(
        '<form id="f"><div class="field"><label for="odd">Oddly typed</label>' +
          '<input type="" id="odd" name="odd"></div>' +
          '<div class="field"><label for="plain">Plain</label>' +
          '<input id="plain" name="plain"></div></form>',
      );
      const fresh = await readFieldInventory(other, genericAdapter);
      // Positive control: the attribute really is the empty string, and
      // both controls still read as plain text boxes.
      expect(await other.locator("#odd").getAttribute("type")).toBe("");
      expect(fresh.inventory.controls.map((control) => control.kind)).toEqual(["text", "text"]);
      for (const control of fresh.inventory.controls) {
        const locator = await resolveControl(other, fresh.handles, control.controlId);
        expect(await locator.count(), control.controlId).toBe(1);
      }
    } finally {
      await other.close();
    }
  });

  it("a fieldset holding two radio groups lends its legend to NEITHER of them", () => {
    // Rung 2 takes a <legend> only when the fieldset holds exactly the
    // group being labelled. The fixture's "Availability" fieldset holds
    // two questions, so each falls through to its own wrapper's label.
    // Without the guard both read "Availability" -- one container's text
    // standing in for two different questions, which is the same class of
    // mistake as the duplicate ids this file is named for.
    expect(byDomName(result, "start_30").visibleLabel).toBe("Can you start within 30 days?");
    expect(byDomName(result, "relocate").visibleLabel).toBe("Are you willing to relocate?");
    // And the two single-group fieldsets DO still take their legends --
    // the guard narrows rung 2, it does not switch it off.
    expect(byDomName(result, "work_auth").visibleLabel).toBe(
      "Are you authorised to work in the United States?",
    );
  });

  it("a <fieldset disabled> keeps its three controls out of the inventory", async () => {
    // Positive control: the controls really are there, and their OWN
    // `disabled` property really does read false -- which is what makes
    // `el.disabled` the wrong check and `el.matches(':disabled')` the
    // right one.
    expect(await page.locator("#relocation_city").count()).toBe(1);
    expect(await page.evaluate("document.querySelector('#relocation_city').disabled")).toBe(false);
    expect(await page.locator("#relocation_city").isDisabled()).toBe(true);
    const names = result.inventory.controls.map((control) => control.domName);
    for (const name of ["relocation_city", "relocation_date", "relocation_notes"]) {
      expect(names, name).not.toContain(name);
    }
  });

  it("a handle that no longer resolves is a stop, not a best guess", async () => {
    const other = await browser.newPage();
    try {
      await other.goto(server.urlFor(EDGE_CASE_FORMS.duplicateIds));
      const fresh = await readFieldInventory(other, genericAdapter);
      const control = byDomName(fresh, "desired_salary");
      // The page changes underneath the plan.
      await other.evaluate("document.querySelector('#application-form').remove()");
      await expect(resolveControl(other, fresh.handles, control.controlId)).rejects.toThrow(
        /now resolves to 0 elements/,
      );
    } finally {
      await other.close();
    }
  });

  it("a POSTING page is not an apply form, and the reader says so rather than reading one", async () => {
    const other = await browser.newPage();
    try {
      await other.goto(server.urlFor(EDGE_CASE_FORMS.postingNoApplyForm));
      const probe = await probePage(other, genericAdapter);
      // One newsletter box. MIN_FORM_CONTROLS is 2, so this is not a form.
      expect(probe.fieldCount).toBe(1);
      expect(formPresent(probe)).toBe(false);

      const context = await readAtsContext(other);
      expect(context.applyForm.kind).toBe("not-found");
      // Generic path: no vendor, so no apply URL to construct. Failing
      // clearly is the answer, not a guessed navigation.
      expect(context.resolution.vendor).toBeNull();

      // And the label ladder stopped at the form: the newsletter box has
      // no label of its own, and `<label>Full name</label>` further down
      // the page belongs to the refer-a-friend widget. A walk that left
      // the scope would report this box as asking for a full name.
      const read = await readFieldInventory(other, genericAdapter);
      expect(read.inventory.controls).toHaveLength(1);
      expect(read.inventory.controls[0].domName).toBe("newsletter_email");
      expect(read.inventory.controls[0].visibleLabel).toBe("");
    } finally {
      await other.close();
    }
  });

  it("with a search form before the apply form, the generic adapter scopes to the BIGGER one", async () => {
    const other = await browser.newPage();
    try {
      await other.goto(server.urlFor(EDGE_CASE_FORMS.searchFormBeforeApplyForm));
      // Positive control: the search form really is first in the document.
      const firstFormId = await other.evaluate("document.querySelector('form').id");
      expect(firstFormId).toBe("site-search");

      const read = await readFieldInventory(other, genericAdapter);
      const names = read.inventory.controls.map((control) => control.domName);
      expect(names).toEqual([
        "applicant_name",
        "applicant_email",
        "applicant_phone",
        "applicant_resume",
      ]);
      // The search box is furniture, not a field on this application.
      expect(names).not.toContain("q");
      // And nothing on the apply form borrowed the header's label.
      expect(byDomName(read, "applicant_name").visibleLabel).toBe("Full name");
    } finally {
      await other.close();
    }
  });

  it("the generic adapter reads this page at all, which is design §3.1's degraded path working", async () => {
    const probe = await probePage(page, genericAdapter);
    expect(probe.matchedVendors).toEqual([]);
    // Ten field ELEMENTS; eight controls, because the four radios are two
    // questions. The gap is the grouping rule, and it is the only place
    // this reader maps more than one element to one controlId.
    // Fourteen field ELEMENTS; ten controls, because the eight radios are
    // four questions. The gap is the grouping rule, and it is the only
    // place this reader maps more than one element to one controlId. The
    // three controls inside the `<fieldset disabled>` are in NEITHER
    // figure -- they are not answerable, so they are not fields.
    expect(probe.fieldCount).toBe(14);
    expect(result.inventory.controls).toHaveLength(10);
    expect(result.inventory.vendor).toBeNull();
  });
});
