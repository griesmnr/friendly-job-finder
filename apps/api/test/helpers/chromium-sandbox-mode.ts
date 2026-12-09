import type { ChromiumSandboxMode } from "../../src/applybot/browser-job.js";

// The sandbox mode for tests whose subject is NOT the sandbox (job flow,
// isolation, egress filtering) but which need a working browser.
//
// The suite runs as root in the dev container, and Chromium cannot sandbox
// as root (ticket 88c8cc0), so these tests launch it with
// "disabled-unsafe" by default. Set APPLYBOT_TEST_CHROMIUM_SANDBOX=required
// to run them sandboxed instead, from a non-root shell in a container
// started with docker/seccomp-chromium.json. The sandbox itself, and the
// default being "required", are covered by test/applybot-sandbox.test.ts.
export const TEST_CHROMIUM_SANDBOX: ChromiumSandboxMode =
  process.env.APPLYBOT_TEST_CHROMIUM_SANDBOX === "required" ? "required" : "disabled-unsafe";
