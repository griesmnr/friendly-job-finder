import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  type FixtureRequest,
  type FixtureRoute,
  type FixtureServer,
  startFixtureServer,
} from "./recording-http-server.js";

// --------------------------------------------------------------------------
// Ticket 7fa9495 (ApplyBot epic 7dfa30b child #1, docs/applybot-form-filling.md
// §9.1): the ApplyBot-specific layer on top of test/helpers/recording-http-server.ts's
// `startFixtureServer`. Everything vendor- and edge-case-specific lives
// here; the server itself knows nothing about ApplyBot.
//
// Serves two kinds of page, both read-only GETs:
//   - CAPTURED_FORMS: sanitised real Greenhouse/Lever/Ashby apply forms
//     (test/fixtures/applybot-forms/forms/*.html), captured by
//     scripts/capture-applybot-fixture.ts.
//   - EDGE_CASE_FORMS: one hand-written page per rule in design §6, listed
//     on the ticket (test/fixtures/applybot-forms/edge-cases/*.html).
//
// And records every POST it receives, however it arrives: the Lever
// fixture's real `<form method="POST">` with no `action` posts back to
// its OWN path (exactly as the real vendor's markup does -- see the
// design doc §2.1), so no special-casing is needed for it; the three
// submit-outcome edge pages each name their own dedicated path so each
// can be configured with a different server response (see
// SUBMIT_OUTCOME_POLICIES below).
// --------------------------------------------------------------------------

const FIXTURES_DIR = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "../fixtures/applybot-forms",
);

/** Every captured real-vendor form, keyed by a short name and mapped to
 * the path the worker/test navigates to. Keeping this list and
 * EDGE_CASE_FORMS below as the SINGLE source of truth for "what pages
 * exist" means a missing fixture file throws at server start (readFileSync
 * below), not silently 404s the first test that happens to hit it. */
export const CAPTURED_FORMS = {
  greenhouse: "/forms/greenhouse.html",
  lever: "/forms/lever.html",
  ashby: "/forms/ashby.html",
} as const;

/** One page per rule in design §6 / the ticket's fifteen. The key names
 * match the ticket's own list so a reviewer can check the two off
 * against each other directly. */
export const EDGE_CASE_FORMS = {
  requiredFieldNoAnswer: "/edge-cases/required-field-no-answer.html",
  absentFromPreferenceModel: "/edge-cases/absent-from-preference-model.html",
  captchaVisible: "/edge-cases/captcha-visible.html",
  captchaInvisible: "/edge-cases/captcha-invisible.html",
  passwordField: "/edge-cases/password-field.html",
  multiPageNext: "/edge-cases/multi-page-next.html",
  fileInputNarrowAccept: "/edge-cases/file-input-narrow-accept.html",
  filePickerOnlyNoRealInput: "/edge-cases/file-picker-only-no-real-input.html",
  requiredEssay: "/edge-cases/required-essay.html",
  requiredAttestation: "/edge-cases/required-attestation.html",
  serverSideOnlyValidation: "/edge-cases/server-side-only-validation.html",
  submit4xx: "/edge-cases/submit-4xx.html",
  submit2xx: "/edge-cases/submit-2xx.html",
  submitTimeout: "/edge-cases/submit-timeout.html",
  promptInjection: "/edge-cases/prompt-injection.html",
  /**
   * Ticket `20576dc`: a location box whose value is DISCARDED unless it
   * was chosen from the list the widget fetches as you type. The only
   * fixture in this directory that carries behaviour rather than markup
   * alone -- see the page's own comment for why it has to.
   */
  locationAutocomplete: "/edge-cases/location-autocomplete.html",
  /**
   * Added by ticket 4a812f0 (child #4), after child #1's fifteen: the
   * extractor's `controlId` uniqueness rule (design §3 layer 2) needs a
   * page where the page's own ids are NOT unique, and no captured vendor
   * form supplies one. See the fixture's own header for what it proves.
   */
  duplicateIds: "/edge-cases/duplicate-ids.html",
  /**
   * Also 4a812f0, added in its review-fix pass: layer 1's other half.
   * Child #1 captured three APPLY forms, so nothing in the suite had seen
   * a POSTING page -- the case where the reader must decide the form is
   * not here. Each fixture's own header says what it pins.
   */
  postingNoApplyForm: "/edge-cases/posting-no-apply-form.html",
  searchFormBeforeApplyForm: "/edge-cases/search-form-before-apply-form.html",
} as const;

export type CapturedFormName = keyof typeof CAPTURED_FORMS;
export type EdgeCaseFormName = keyof typeof EDGE_CASE_FORMS;

/** Dedicated POST endpoints the three submit-outcome edge pages target
 * (their <form action="..."> points here, not at themselves), each
 * configured with the outcome its filename claims. "Longer than any sane
 * test timeout" for the hang case mirrors applybot.test.ts's own
 * HELD_MS-style pattern elsewhere in this suite: the server really will
 * answer eventually, long after any test's own bounded wait gave up on it,
 * and `close()` tears down the pending timer either way. */
export const SUBMIT_TIMEOUT_HANG_MS = 60_000;
const SUBMIT_OUTCOME_POLICIES: Record<string, FixtureRoute> = {
  "/edge-cases/submit/4xx": {
    status: 422,
    contentType: "text/html; charset=utf-8",
    body: "<!doctype html><title>Unprocessable</title><p>Something about this submission was rejected.</p>",
  },
  "/edge-cases/submit/2xx": {
    status: 200,
    contentType: "text/html; charset=utf-8",
    body: "<!doctype html><title>Thanks for applying</title><p>Thanks for applying!</p>",
  },
  "/edge-cases/submit/timeout": {
    status: 200,
    contentType: "text/html; charset=utf-8",
    body: "<!doctype html><title>Eventually</title><p>This took its time.</p>",
    delayMs: SUBMIT_TIMEOUT_HANG_MS,
  },
};

/** The generic answer for a POST this server has no specific policy for --
 * principally the Lever fixture's own self-submit, and
 * server-side-only-validation.html's self-submit. A plain, vendor-neutral
 * "thanks" page: nothing a test needs to assert on the BODY of, since the
 * whole point of this server is that tests assert on what it RECORDED,
 * not on what it returned. */
const DEFAULT_SUBMIT_RESPONSE: FixtureRoute = {
  status: 200,
  contentType: "text/html; charset=utf-8",
  body: "<!doctype html><title>Received</title><p>Received.</p>",
};

function loadPage(relativePath: string): Buffer {
  // Deliberately NOT caught: a missing fixture file should fail the
  // server's startup loudly, not 404 the first test that requests it.
  return readFileSync(path.join(FIXTURES_DIR, relativePath));
}

export type ApplyBotFormFixtureServer = FixtureServer & {
  urlFor: (relativePath: string) => string;
};

export async function startApplyBotFormFixtureServer(): Promise<ApplyBotFormFixtureServer> {
  const pagePaths = [...Object.values(CAPTURED_FORMS), ...Object.values(EDGE_CASE_FORMS)];
  const pages = new Map<string, Buffer>(pagePaths.map((p) => [p, loadPage(p)]));

  const server = await startFixtureServer((method, pathname) => {
    // `pathname` arrives already stripped of any query string --
    // startFixtureServer does that once, itself, and records requests
    // under the same stripped value (review fix #5: a prior version
    // stripped it here but recorded the raw url, so a request with a
    // query string could never be found by requestsTo()/lastRequest()).
    if (method === "GET") {
      const body = pages.get(pathname);
      if (body) return { status: 200, contentType: "text/html; charset=utf-8", body };
      return { status: 404, contentType: "text/plain", body: "not found" };
    }
    if (method === "POST") {
      return SUBMIT_OUTCOME_POLICIES[pathname] ?? DEFAULT_SUBMIT_RESPONSE;
    }
    return { status: 405, contentType: "text/plain", body: "method not allowed" };
  });

  return { ...server, urlFor: (relativePath: string) => `${server.origin}${relativePath}` };
}

/** Convenience re-export: a test asserting "the fixture received exactly
 * one POST" wants this shape without importing the lower-level server
 * module directly. */
export type { FixtureRequest };
