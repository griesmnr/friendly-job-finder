import { describe, expect, it } from "vitest";
import { KNOWN_CAPTCHA_HOSTS, sanitizeCapturedForm } from "../scripts/applybot-fixture-sanitize.js";

// --------------------------------------------------------------------------
// Ticket 7fa9495: the capture script's sanitizer is pure and deterministic,
// so it gets its own unit test against synthetic HTML -- separate from
// test/applybot-form-fixtures.test.ts, which asserts the same PROPERTIES
// against the real, committed, already-sanitized fixtures. This file is
// "does the function work"; that one is "did we actually run it, and run
// it recently enough that the committed files still satisfy it".
// --------------------------------------------------------------------------

const SAMPLE = `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width">
<meta property="og:title" content="Job Application for Engineer at Acme">
<title>Job Application for Engineer at Acme</title>
<link rel="stylesheet" href="https://cdn.acme.example/app.css">
<script src="https://cdn.acme.example/widget.js"></script>
<style>.logo { background-image: url(https://cdn.acme.example/logo.png); }</style>
</head>
<body>
<img src="https://cdn.acme.example/logo.png" alt="Acme logo">
<iframe src="https://challenges.cloudflare.com/turnstile/v0/frame"></iframe>
<p>Welcome to Acme's application form. Acme is hiring!</p>
<script>
  window.__appData = { "organization": { "name": "Acme" }, "bio": "Acme was founded by <a href=\\"https://linkedin.com/in/someone\\">Someone</a>." };
</script>
<noscript>Acme requires JavaScript.</noscript>
<form method="POST" action="/acme/jobs/123">
<label for="name">Name*</label>
<input id="name" type="text" required aria-required="true">
</form>
</body>
</html>`;

describe("sanitizeCapturedForm", () => {
  it("removes every <script> and <noscript>, including an inline script with no src (Ashby's shape)", () => {
    const { html, removedScriptTags } = sanitizeCapturedForm(SAMPLE, { redactTerms: ["Acme"] });
    expect(html).not.toMatch(/<script\b/i);
    expect(html).not.toMatch(/<noscript\b/i);
    expect(html).not.toContain("window.__appData");
    expect(removedScriptTags).toBe(3); // widget.js, inline __appData, noscript
  });

  it("removes every <iframe>, <link>, and <img>", () => {
    const { html, removedIframeTags, removedResourceTags } = sanitizeCapturedForm(SAMPLE, {
      redactTerms: ["Acme"],
    });
    expect(html).not.toMatch(/<iframe\b/i);
    expect(html).not.toMatch(/<link\b/i);
    expect(html).not.toMatch(/<img\b/i);
    expect(removedIframeTags).toBe(1);
    expect(removedResourceTags).toBe(2); // link + img
  });

  it("keeps charset/viewport <meta> but drops og:/twitter:/etc.", () => {
    const { html, removedMetaTags } = sanitizeCapturedForm(SAMPLE, { redactTerms: ["Acme"] });
    expect(html).toMatch(/<meta charset="utf-8">/);
    expect(html).toMatch(/<meta name="viewport"/);
    expect(html).not.toMatch(/og:title/);
    expect(removedMetaTags).toBe(1);
  });

  it("neutralizes an external url(...) inside inline CSS", () => {
    const { html, neutralizedExternalUrls } = sanitizeCapturedForm(SAMPLE, {
      redactTerms: ["Acme"],
    });
    expect(html).not.toMatch(/url\(https?:\/\//);
    expect(neutralizedExternalUrls).toBe(1);
  });

  it("redacts the employer's name everywhere -- text, title, href path segment -- case-insensitively, and counts hits", () => {
    const { html, redactedTermHits } = sanitizeCapturedForm(SAMPLE, { redactTerms: ["Acme"] });
    expect(html.toLowerCase()).not.toContain("acme");
    expect(html).toContain("ExampleCo's application form. ExampleCo is hiring!");
    expect(html).toContain("<title>Job Application for Engineer at ExampleCo</title>");
    expect(html).toContain('action="/ExampleCo/jobs/123"');
    expect(redactedTermHits.Acme).toBeGreaterThan(0);
  });

  it("supports a custom replacement string", () => {
    const { html } = sanitizeCapturedForm(SAMPLE, {
      redactTerms: ["Acme"],
      replacement: "REDACTED",
    });
    expect(html).toContain("REDACTED's application form");
    expect(html).not.toContain("ExampleCo");
  });

  it("preserves required-field structure untouched by any of the above", () => {
    const { html } = sanitizeCapturedForm(SAMPLE, { redactTerms: ["Acme"] });
    expect(html).toMatch(/<input id="name" type="text" required aria-required="true">/);
  });

  it("reports zero hits for a term that never appeared, rather than throwing", () => {
    const { redactedTermHits } = sanitizeCapturedForm(SAMPLE, { redactTerms: ["NeverPresentCo"] });
    expect(redactedTermHits.NeverPresentCo).toBe(0);
  });

  it("KNOWN_CAPTCHA_HOSTS matches the host this sample's iframe used", () => {
    expect(KNOWN_CAPTCHA_HOSTS).toContain("challenges.cloudflare.com");
  });
});

// --------------------------------------------------------------------------
// Review fix #2 (ticket 7fa9495): a real Lever capture carried a LIVE
// LinkedIn Apply-widget API key, an org URN, the posting's job code, a
// live hCaptcha sitekey, an account id, and a recruiter's user id -- none
// of which any employer-name redaction touches, because none of them are
// the employer's name. This sample reproduces that SHAPE (entity-encoded
// fake `<script>` inside `data-lnkd-debug`, plus the two <input> fields)
// in miniature, with EVERY value synthetic -- same discipline as SAMPLE
// above ("Acme", `cdn.acme.example`): the sanitiser cannot tell a real
// secret from a fake one shaped like it.
//
// A second review round on this exact ticket (7fa9495) found that an
// earlier version of this file had re-typed the REAL leaked values here
// -- in a test proving they were removed -- which defeats the point as
// badly as shipping them in the fixture would have, and committed them a
// second time after the first history rewrite. Every id below is a
// repeated-digit placeholder (`00000000-...`, `11111111-...`), chosen so
// it reads as obviously fake on sight rather than merely "a UUID that
// isn't the one that leaked", and every assertion below checks the
// SHAPE of the blanked value (no quoted content at all), never a
// specific literal.
// --------------------------------------------------------------------------
const CREDENTIAL_SAMPLE = `<span class="IN-widget" data-lnkd-debug="&lt;script type=&quot;IN/AwliWidget+init&quot; data-api-key=&quot;fakeapikey000001&quot; data-integration-context=&quot;urn:li:organization:0000000&quot; data-company-job-code=&quot;00000000-0000-0000-0000-000000000000&quot;&gt;&lt;/script&gt;"></span>
<div class="h-captcha" data-sitekey="11111111-1111-1111-1111-111111111111"></div>
<form method="POST">
<input type="hidden" name="accountId" value="22222222-2222-2222-2222-222222222222">
<input type="hidden" value="{&quot;updatedByUserId&quot;:&quot;33333333-3333-3333-3333-333333333333&quot;,&quot;id&quot;:&quot;44444444-4444-4444-4444-444444444444&quot;}" name="cards[44444444-4444-4444-4444-444444444444][baseTemplate]">
</form>`;

describe("sanitizeCapturedForm: third-party credentials and identifiers (review fix #2)", () => {
  it("blanks data-lnkd-debug (and the entity-encoded fake <script> + API key + org URN + job code it was carrying), and data-sitekey -- keeping both attributes present, empty", () => {
    const { html, blankedAttributes } = sanitizeCapturedForm(CREDENTIAL_SAMPLE, {
      redactTerms: [],
    });
    expect(html).toContain('data-lnkd-debug=""');
    expect(html).toContain('data-sitekey=""');
    // Shape assertions, not literal-value ones: proving the ATTRIBUTE is
    // blank (no quoted content at all) is what matters, and it also
    // means this test can never accidentally pass by looking for a
    // specific string that happens not to be present for an unrelated
    // reason.
    expect(html).not.toMatch(/data-lnkd-debug="[^"]/);
    expect(html).not.toMatch(/data-api-key="[^"]/);
    expect(html).not.toMatch(/data-integration-context="[^"]/);
    expect(html).not.toMatch(/data-company-job-code="[^"]/);
    expect(html).not.toMatch(/data-sitekey="[^"]/);
    expect(html).not.toContain("&lt;script"); // the entity-encoded fake <script> it was carrying
    expect(blankedAttributes).toBe(2); // data-lnkd-debug, data-sitekey (the other 3 names only ever occur NESTED inside data-lnkd-debug's value)
  });

  it("blanks accountId's and cards[...][baseTemplate]'s VALUE but keeps the <input> and its name -- the Lever adapter needs both", () => {
    const { html, blankedInputValues } = sanitizeCapturedForm(CREDENTIAL_SAMPLE, {
      redactTerms: [],
    });
    expect(html).toMatch(/<input type="hidden" name="accountId" value="">/);
    expect(html).toMatch(/<input type="hidden" value="" name="cards\[[^\]]+\]\[baseTemplate\]">/);
    // Shape, not literal value: neither input's `value=""` has ANY
    // quoted content left, which is what "blanked" means, regardless of
    // what the original value was.
    expect(html).not.toMatch(/name="accountId" value="[^"]/);
    expect(html).not.toMatch(/name="cards\[[^\]]+\]\[baseTemplate\]" value="[^"]/);
    expect(html).not.toContain("updatedByUserId");
    expect(blankedInputValues).toBe(2);
  });

  it("does not blank an <input> whose name does not match the known credential-bearing fields", () => {
    const { html } = sanitizeCapturedForm('<input type="text" name="name" value="Jordan">', {
      redactTerms: [],
    });
    expect(html).toContain('value="Jordan"');
  });
});
