// --------------------------------------------------------------------------
// Loaded before every api test file (vitest.config.ts's setupFiles).
//
// Ticket c025609's acceptance criteria: no test may make a real network
// call to Anthropic. Tests inject fakes (see test/resume-analysis.test.ts),
// and buildApp() defaults to a disabled analyzer -- this file is the
// backstop for when one of those is forgotten:
//
//  1. Clears every credential the Anthropic SDK would pick up from the
//     environment, so createAnthropicClientFromEnv() answers null (feature
//     off) even when the developer's shell or .env has a real key.
//  2. Wraps fetch so any request to an anthropic.com host fails loudly
//     instead of quietly spending money. The SDK resolves globalThis.fetch
//     when a client is constructed, which always happens after this runs.
// --------------------------------------------------------------------------

for (const name of ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL"]) {
  delete process.env[name];
}

const realFetch = globalThis.fetch;

globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
  const url =
    typeof input === "string" ? input : input instanceof URL ? input.href : (input as Request).url;
  const host = new URL(url).hostname;
  if (host === "anthropic.com" || host.endsWith(".anthropic.com")) {
    throw new Error(
      `Test attempted a live Anthropic request (${host}). Inject a fake client instead -- see test/setup/no-live-anthropic.ts.`,
    );
  }
  return realFetch(input, init);
}) as typeof fetch;
