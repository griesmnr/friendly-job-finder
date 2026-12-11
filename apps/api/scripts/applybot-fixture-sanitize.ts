// --------------------------------------------------------------------------
// Ticket 7fa9495: the one piece of logic that stands between a captured
// real application form and a fixture safe to commit. Pure and
// deterministic -- no DOM, no browser -- so it is cheaply unit-testable
// (test/applybot-fixture-sanitize.test.ts) independent of the real network
// capture in capture-applybot-fixture.ts, which is the only caller.
//
// What "sanitised" means here, concretely:
//   1. No third-party script ever runs again. Every <script> and
//      <noscript> is removed, not just the ones with an external `src` --
//      Ashby in particular inlines the entire form-building payload
//      (`window.__appData`) in a <script> body with no `src` at all, and
//      that payload is where most of a job posting's identifying prose
//      actually lives (see the capture script's header comment).
//   2. No request to anything, ever. Every <iframe>, <link>, <img>,
//      <picture>, <source>, <video>, <audio>, <object> and <embed> is
//      removed outright -- a captcha challenge iframe and a vendor's CDN
//      logo are the same problem for a fixture that must run offline in
//      CI: both are a network call this server did not promise to answer.
//      A handful of non-network <meta> tags survive (charset, viewport);
//      the rest (og:*, twitter:*, analytics ids) often carry the same
//      identifying text #4 would, so they go too.
//   3. No residual external url(...) in whatever inline CSS survives (a
//      background-image on a <div>, say).
//   4. No employer name. `redactTerms` is matched case-insensitively,
//      whole string, everywhere in the remaining markup -- text nodes AND
//      attribute values (aria-label, alt, title, href path segments like
//      Ashby's own `/<org-slug>/...` board URL, which is the org's chosen
//      name, not a platform fact). Getting this len wrong in either
//      direction (too broad: breaks a platform host string purely by bad
//      luck of spelling; too narrow: a name survives) is why the capture
//      script prints a hit count per term and the sanitize test asserts
//      specific survivors, rather than trusting "ran without crashing".
//      A term matching suspiciously often (capture-applybot-fixture.ts's
//      SUSPICIOUSLY_HIGH_HIT_COUNT) is the sign of exactly this mistake:
//      redacting "Ashby" on an Ashby-hosted posting hit 46 distinct
//      platform class hooks (173 occurrences), including the real
//      submit button's ONLY identity (ticket 7fa9495 review, fix #1).
//   5. No third party's credentials or another person's identifier,
//      regardless of employer-name redaction. Lever's markup embeds a
//      LinkedIn "Apply with LinkedIn" widget as an HTML-ENTITY-ENCODED
//      `<script>` string inside `data-lnkd-debug` -- invisible to a
//      "does this contain `<script`" check, because it is spelled
//      `&lt;script`, never `<script`. That one attribute carries a live
//      API key, an org URN, and the posting's job code; separately, the
//      custom-question `cards[...][baseTemplate]` hidden field carries
//      the recruiter who last edited the question, by user id (ticket
//      7fa9495 review, fix #2). BLANK_ATTRIBUTE_NAMES and
//      BLANK_INPUT_VALUE_NAMES below handle this -- blanking the VALUE,
//      never removing the attribute or the input, because some of these
//      (`accountId`, the `cards[...]` fields) are structurally
//      load-bearing for the Lever adapter.
// --------------------------------------------------------------------------

export interface SanitizeOptions {
  /** Case-insensitive, matched as a literal substring (not a whole-word
   * regex -- deliberately: "Ashby" must also catch "Ashby's", "AshbyHQ"
   * written without the "hq" suffix in prose, etc). Each term's hit count
   * is returned so the caller can print it and so the sanitize test can
   * pin exact numbers against a fixed input. */
  redactTerms: readonly string[];
  /** Replaces every redacted term. Defaults to "ExampleCo". */
  replacement?: string;
}

export interface SanitizeResult {
  html: string;
  /** Diagnostics, in the order sanitize() applies them -- printed by the
   * capture script, asserted by the test. */
  removedScriptTags: number;
  removedIframeTags: number;
  removedResourceTags: number;
  removedMetaTags: number;
  neutralizedExternalUrls: number;
  blankedAttributes: number;
  blankedInputValues: number;
  /** term -> number of case-insensitive occurrences replaced. */
  redactedTermHits: Record<string, number>;
}

const DEFAULT_REPLACEMENT = "ExampleCo";

/** Tags whose very presence is a network call this fixture must never make
 * again, once rendered: a CDN logo, a font, a captcha iframe, a preload
 * link. Unlike <script>/<iframe>, these are frequently self-closing or
 * void elements, so they are matched as a single tag, not a tag pair. */
const RESOURCE_TAGS = ["link", "img", "picture", "source", "video", "audio", "object", "embed"];

/** Attribute names whose VALUE is blanked wherever found, regardless of
 * employer-name redaction -- these are third-party credentials and
 * identifiers (a LinkedIn Apply widget's API key and org URN, a
 * captcha sitekey), not prose. The attribute itself is kept: it is real
 * markup every vendor using the same widget would have, just never with
 * a real secret in it. Measured on Lever (ticket 7fa9495 review, fix #2);
 * `data-lnkd-debug` is the one that matters most, because it carries the
 * other three HTML-entity-encoded inside itself as a fake `<script>`
 * string that a plain `<script` substring check cannot see. */
const BLANK_ATTRIBUTE_NAMES = [
  "data-lnkd-debug",
  "data-api-key",
  "data-integration-context",
  "data-company-job-code",
  "data-sitekey",
];

/** <input> `name`s whose VALUE is blanked -- these hold a real identifier
 * (an account id; a custom question's template JSON, which on Lever
 * embeds `updatedByUserId`: the employer's recruiter who last edited that
 * question) rather than form structure. The INPUT is kept, name and all:
 * `accountId` and the `cards[...]` fields are structurally load-bearing
 * for the Lever adapter child #4 will write, so removing them would trade
 * one fidelity bug for another. */
function shouldBlankInputValue(name: string): boolean {
  return name === "accountId" || /^cards\[[^\]]+\]\[baseTemplate\]$/.test(name);
}

function countMatches(pattern: RegExp, text: string): number {
  return (text.match(pattern) ?? []).length;
}

function escapeRegExp(term: string): string {
  return term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function sanitizeCapturedForm(input: string, options: SanitizeOptions): SanitizeResult {
  let html = input;

  const scriptPattern = /<(script|noscript)\b[^>]*>[\s\S]*?<\/\1>/gi;
  const removedScriptTags = countMatches(scriptPattern, html);
  html = html.replace(scriptPattern, "");

  // Paired <iframe>...</iframe> AND the (rarer) self-closing <iframe ... />.
  const iframePairPattern = /<iframe\b[^>]*>[\s\S]*?<\/iframe>/gi;
  const iframeVoidPattern = /<iframe\b[^>]*\/>/gi;
  const removedIframeTags =
    countMatches(iframePairPattern, html) + countMatches(iframeVoidPattern, html);
  html = html.replace(iframePairPattern, "").replace(iframeVoidPattern, "");

  // RESOURCE_TAGS: strip the opening tag always; strip a closing tag too
  // for the ones that are commonly used as a pair (<picture>, <video>,
  // <audio>, <object>) rather than void (<img>, <link>, <source>, <embed>).
  let removedResourceTags = 0;
  for (const tag of RESOURCE_TAGS) {
    const openPattern = new RegExp(`<${tag}\\b[^>]*>`, "gi");
    removedResourceTags += countMatches(openPattern, html);
    html = html.replace(openPattern, "");
    const closePattern = new RegExp(`</${tag}>`, "gi");
    html = html.replace(closePattern, "");
  }

  // <meta>: keep charset/viewport (layout-neutral, identity-neutral),
  // drop everything else (og:*, twitter:*, analytics verification tags,
  // description -- all of which tend to restate the job title and
  // employer name verbatim).
  const metaPattern = /<meta\b[^>]*>/gi;
  let removedMetaTags = 0;
  html = html.replace(metaPattern, (tag) => {
    if (/\b(charset|viewport)\b/i.test(tag)) return tag;
    removedMetaTags++;
    return "";
  });

  const externalUrlPattern = /url\(\s*(['"]?)https?:\/\/[^'")]*\1\s*\)/gi;
  const neutralizedExternalUrls = countMatches(externalUrlPattern, html);
  html = html.replace(externalUrlPattern, "url()");

  // Third-party credentials and identifiers, independent of employer-name
  // redaction (ticket 7fa9495 review, fix #2). Blank the VALUE, keep the
  // attribute -- these HTML-entity-encoded values never contain a literal
  // `"`, so a plain `[^"]*` between the real quotes is exact.
  let blankedAttributes = 0;
  for (const attr of BLANK_ATTRIBUTE_NAMES) {
    const pattern = new RegExp(`${attr}="[^"]*"`, "gi");
    blankedAttributes += countMatches(pattern, html);
    html = html.replace(pattern, `${attr}=""`);
  }

  // Same idea, by <input name="..."> rather than by attribute name --
  // `accountId` and a custom question's `cards[...][baseTemplate]`
  // template JSON (which carries `updatedByUserId`, the employer's
  // recruiter, on Lever). The input itself, and its `name`, survive.
  let blankedInputValues = 0;
  html = html.replace(/<input\b[^>]*>/gi, (tag) => {
    const name = /\bname="([^"]*)"/.exec(tag)?.[1];
    if (!name || !shouldBlankInputValue(name) || !/\bvalue="[^"]*"/.test(tag)) return tag;
    blankedInputValues++;
    return tag.replace(/\bvalue="[^"]*"/, 'value=""');
  });

  const replacement = options.replacement ?? DEFAULT_REPLACEMENT;
  const redactedTermHits: Record<string, number> = {};
  for (const term of options.redactTerms) {
    const pattern = new RegExp(escapeRegExp(term), "gi");
    redactedTermHits[term] = countMatches(pattern, html);
    html = html.replace(pattern, replacement);
  }

  return {
    html,
    removedScriptTags,
    removedIframeTags,
    removedResourceTags,
    removedMetaTags,
    neutralizedExternalUrls,
    blankedAttributes,
    blankedInputValues,
    redactedTermHits,
  };
}

/** Hosts that identify a captcha/bot-check vendor (design doc §6.3). Used
 * by the sanitize test and by applybot-form-fixture.test.ts to assert none
 * survive in a committed fixture -- deliberately the same list §6.3 gives
 * child #2/#4 for DETECTING a captcha, so "sanitised" and "detectable" stay
 * expressed against one list rather than two that can drift apart. */
export const KNOWN_CAPTCHA_HOSTS = [
  "hcaptcha.com",
  "recaptcha.net",
  "google.com/recaptcha",
  "challenges.cloudflare.com",
  "content.googleapis.com",
] as const;
