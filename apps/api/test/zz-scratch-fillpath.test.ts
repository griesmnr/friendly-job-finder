import { type Browser, type Page, chromium } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readAtsContext } from "../src/applybot/ats/read.js";
import { readFieldInventory } from "../src/applybot/fields/inventory.js";
import { resolveControl } from "../src/applybot/fields/inventory.js";
import { CAPTURED_FORMS, startApplyBotFormFixtureServer } from "./helpers/applybot-form-fixture.js";

describe("scratch: does fill break on ashby radio groups", () => {
  let browser: Browser;
  let server: Awaited<ReturnType<typeof startApplyBotFormFixtureServer>>;
  let page: Page;

  beforeAll(async () => {
    browser = await chromium.launch({ headless: true });
    server = await startApplyBotFormFixtureServer();
    page = await browser.newPage();
  }, 60_000);

  afterAll(async () => {
    await browser?.close();
    await server?.close();
  });

  it("resolveControl throws when asked to pick the fallback-value option on a real ashby radio group", async () => {
    await page.goto(server.urlFor(CAPTURED_FORMS.ashby));
    const context = await readAtsContext(page);
    const { inventory, handles } = await readFieldInventory(page, context.resolution.adapter);
    const radioGroup = inventory.controls.find((c) => c.kind === "radio_group");
    expect(radioGroup, "expected at least one radio_group control on ashby.html").toBeDefined();
    if (!radioGroup) return;
    console.log("radioGroup label:", radioGroup.visibleLabel);
    console.log("radioGroup options:", JSON.stringify(radioGroup.options));
    const chosen = radioGroup.options?.[0];
    expect(chosen).toBeDefined();
    if (!chosen) return;
    console.log("attempting resolveControl with optionValue =", JSON.stringify(chosen.value));
    let threw: unknown = null;
    try {
      await resolveControl(page, handles, radioGroup.controlId, chosen.value);
    } catch (err) {
      threw = err;
    }
    console.log("threw:", threw instanceof Error ? threw.message : threw);
    expect(threw).not.toBeNull();
  }, 30_000);
});
