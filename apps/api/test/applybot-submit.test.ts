import type {
  ApplicationPreferences,
  ApplyBotSubmitObservation,
} from "@friendly-job-finder/shared";
import { type Browser, type Page, chromium } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DEFAULT_APPLICATION_PREFERENCES } from "../src/application-preferences/routes.js";
import type { PostSubmitProbeResult } from "../src/applybot/ats/dom-probe.js";
import { readAtsContext } from "../src/applybot/ats/read.js";
import type { AtsAdapter, SubmitEndpoint } from "../src/applybot/ats/types.js";
import { readFieldInventory } from "../src/applybot/fields/inventory.js";
import type { FieldMapper } from "../src/applybot/fields/mapper.js";
import { buildFillPlan } from "../src/applybot/fields/plan.js";
import { claimStructuralAll } from "../src/applybot/fields/structural.js";
import { ApplySubmitBoundaryError, type ClaimedApplyJob } from "../src/applybot/jobs.js";
import {
  RENDERED_CHALLENGE_MIN_PX,
  challengePauseSummary,
  decideRenderedChallenge,
  midFillChallengePauseSummary,
  readRenderedChallenge,
} from "../src/applybot/submission/bot-check.js";
import { createFillStep } from "../src/applybot/submission/fill.js";
import { installSubmissionObserver, observerFor } from "../src/applybot/submission/observer.js";
import { createPlanStep } from "../src/applybot/submission/plan.js";
import { locateSubmitControl } from "../src/applybot/submission/submit-control.js";
import { createSubmitStep, decideSubmitVerdict } from "../src/applybot/submission/submit.js";
import type {
  PreparedApplication,
  SubmissionDependencies,
} from "../src/applybot/submission/types.js";
import {
  EDGE_CASE_FORMS,
  startApplyBotFormFixtureServer,
} from "./helpers/applybot-form-fixture.js";
import {
  type FixtureRoute,
  type FixtureServer,
  startFixtureServer,
} from "./helpers/recording-http-server.js";

// --------------------------------------------------------------------------
// Ticket 98c9697 (ApplyBot epic 7dfa30b child #8, design
// docs/applybot-form-filling.md §5.2, §5.4, §6.3, §6.7).
//
// THE TICKET THAT MAKES APPLYBOT CLICK A SUBMIT BUTTON. Four properties,
// one describe block each:
//
//   1. §5.4's three conditions, as a pure decision table. Every row that
//      rejects a way an application gets silently lost has a test that
//      fails if the row is removed.
//   2. §5.2's one irreversible action, against a REAL Chromium and a REAL
//      HTTP server: exactly one POST reaches the server, the verdict comes
//      from what the server said and what the page then showed, and the
//      observation record §5.4 asks for is written on every unknown.
//   3. §6.3's unconditional row: a visible, rendered challenge always
//      pauses -- driven against the committed `captcha-visible.html`.
//   4. §6.7's required attestation: the form fills nothing and PAUSES,
//      structurally, instead of submitting -- driven against the committed
//      `required-attestation.html`.
//
// WHAT IS DELIBERATELY NOT HERE: nothing in this file reads the SHIPPED
// destination policy. (It used to say "`AUTOMATE_ALLOWLIST` stays empty,
// every vendor stays `prepare_only`"; `fbf4c11` retired that table on
// 2026-12-30.) The tests that need the worker to REACH `submit` use the
// test-only policy override (../src/applybot/ats/read.ts's
// `DestinationPolicyFn`), which was 98c9697's own acceptance criterion in
// those words and which now serves only to keep this file independent of
// the table. The worker/database half lives in
// test/applybot-submit-worker.test.ts; the SIGKILL half, with a real
// detached process and a real click, in test/applybot-crash-retry.test.ts.
//
// Chromium is launched as every other ApplyBot DOM test launches it. The
// browser hardening is runBrowserJob's (test/applybot-sandbox.test.ts).
// --------------------------------------------------------------------------

/**
 * The page's own `document`, for the callbacks below that Playwright
 * serializes and runs INSIDE Chromium rather than in this Node process.
 *
 * Declared here rather than by putting `"lib": ["DOM"]` in
 * tsconfig.check.json, for the reason that file gives and
 * test/applybot-egress.test.ts already follows for `window`: `document` in
 * a Node file is a real mistake this package can make, and admitting the
 * DOM package-wide to spare these lines would stop it being caught
 * anywhere. The shape is the narrowest each call site actually needs.
 */
declare const document: {
  querySelector(selector: string): { replaceWith(node: unknown): void } | null;
  querySelectorAll(selector: string): ArrayLike<{
    value: string;
    type: string;
    checked: boolean;
  }>;
  createElement(tag: string): {
    textContent: string;
    /** Widened for af267d5's review-fix test, which covers the submit control. */
    setAttribute(name: string, value: string): void;
  };
  body: { appendChild(node: unknown): void };
};

const DOCX = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";

function observed(
  overrides: Partial<{
    method: string;
    url: string;
    status: number | null;
    location: string | null;
    matchedSubmitEndpoint: boolean | null;
  }> = {},
) {
  return {
    method: "POST",
    url: "https://jobs.lever.co/acme/123/apply",
    status: 200,
    location: null,
    matchedSubmitEndpoint: true,
    ...overrides,
  };
}

const DECLARED: SubmitEndpoint = {
  kind: "declared",
  derivedFrom: "a test",
  matcher: {
    method: "POST",
    originPattern: /^https:\/\/jobs\.lever\.co$/,
    pathPattern: /\/apply\/?$/,
    confirmationUrlPattern: /^https:\/\/jobs\.lever\.co\/[^/]+\/[^/]+\/thanks$/,
  },
};

/** A page that satisfies §5.4 condition 3's fallback: form gone, no error. */
const CLEAN_PAGE: PostSubmitProbeResult = {
  formPresent: false,
  errorPhrase: null,
  confirmationFound: null,
};

// ==========================================================================
// 1. Design §5.4's three conditions, pure.
// ==========================================================================

describe("the evidence test for 'has this actually submitted?' (design §5.4)", () => {
  it("says submitted when all three conditions pass", () => {
    const verdict = decideSubmitVerdict({
      endpoint: DECLARED,
      observed: [observed()],
      page: CLEAN_PAGE,
    });
    expect(verdict.kind).toBe("submitted");
  });

  // ---- Condition 1: the matcher.
  it("can NEVER reach the positive verdict for an uncalibrated vendor", () => {
    // §5.4: "A vendor with no declared matcher can never reach the positive
    // verdict, which is the correct default for a vendor we have not
    // studied." Greenhouse and Ashby are both uncalibrated today, which is
    // why this is the single most load-bearing row in the table.
    const verdict = decideSubmitVerdict({
      endpoint: { kind: "uncalibrated", reason: "submits from JavaScript" },
      observed: [observed()],
      page: CLEAN_PAGE,
    });
    expect(verdict.kind).toBe("unknown");
    expect(verdict.kind === "unknown" && verdict.detail).toMatch(/no measured submit endpoint/);
  });

  it("rejects a 200 from telemetry, which is the whole reason one 2xx is not enough", () => {
    // §5.4: "'Exactly one non-GET to the ATS origin returned 2xx' is
    // satisfied by telemetry, a draft autosave, a captcha token exchange,
    // or an analytics beacon." Here the real submit never happened and a
    // beacon answered 200; the first draft of the design recorded that as
    // `succeeded`.
    const verdict = decideSubmitVerdict({
      endpoint: DECLARED,
      observed: [
        observed({ url: "https://jobs.lever.co/events/track", matchedSubmitEndpoint: false }),
      ],
      page: CLEAN_PAGE,
    });
    expect(verdict.kind).toBe("unknown");
    expect(verdict.kind === "unknown" && verdict.detail).toMatch(/no request matched/);
  });

  it("refuses to pick between two matching requests", () => {
    const verdict = decideSubmitVerdict({
      endpoint: DECLARED,
      observed: [observed(), observed()],
      page: CLEAN_PAGE,
    });
    expect(verdict.kind).toBe("unknown");
    expect(verdict.kind === "unknown" && verdict.detail).toMatch(/2 requests matched/);
  });

  it("treats a matching request that never completed as unknown", () => {
    const verdict = decideSubmitVerdict({
      endpoint: DECLARED,
      observed: [observed({ status: null })],
      page: CLEAN_PAGE,
    });
    expect(verdict.kind).toBe("unknown");
    expect(verdict.kind === "unknown" && verdict.detail).toMatch(/never completed/);
  });

  // ------------------------------------------------------------------
  // TICKET af267d5: THE SUBMIT-TIME BOT CHECK, INSIDE CONDITION 1'S
  // "nothing matched" BRANCH.
  //
  // The signature is three conditions and every one of them is tested
  // BOTH ways here, because a wrong confident sentence about a burned
  // application is worse than the vague one it replaces. THE REFUSALS ARE
  // THE POINT of this block, not the positive.
  // ------------------------------------------------------------------
  const HCAPTCHA_CALL = { url: "https://api.hcaptcha.com/checkcaptcha" };
  const TRACKING_CALL = { url: "https://www.linkedin.com/li/track" };

  /** The shape all three of Nicole's 2027-01-01 runs produced. */
  function botCheckRecord(): ReturnType<typeof observed>[] {
    return [
      observed({ ...HCAPTCHA_CALL, status: null, matchedSubmitEndpoint: false }),
      ...Array.from({ length: 10 }, () =>
        observed({ ...TRACKING_CALL, status: 200, matchedSubmitEndpoint: false }),
      ),
    ];
  }

  it("names the bot check, the host and the ordering when the press invoked one", () => {
    const verdict = decideSubmitVerdict({
      endpoint: DECLARED,
      observed: botCheckRecord(),
      page: { formPresent: true, errorPhrase: null, confirmationFound: null },
      clickCompleted: true,
    });
    expect(verdict.kind).toBe("unknown");
    const detail = verdict.kind === "unknown" ? verdict.detail : "";
    // The three facts, and nothing beyond them.
    expect(detail).toMatch(/a bot check was invoked when Submit was pressed/);
    expect(detail).toContain("api.hcaptcha.com");
    expect(detail).toMatch(/the first of the 11 non-GET request\(s\)/);
    expect(detail).toMatch(/none of them matched this application system's submit endpoint/);
    // AND NOT THE GENERIC SHRUG IT REPLACES.
    expect(detail).not.toMatch(/no request matched this application system's submit endpoint/);
    // §5.4 HAS NO "definitely not submitted", so the sentence may name what
    // it saw and must not conclude from it. The words a reader would use to
    // claim non-submission are the ones this must never contain.
    expect(detail).not.toMatch(/not submitted|nothing was sent|did not submit|instead of/i);
    // No status: an unknown with no employer answer keeps "I do not know",
    // which is what `employerServerAnsweredReason` would otherwise replace.
    expect(verdict.kind === "unknown" && verdict.httpStatus).toBeUndefined();
  });

  it("REFUSES the signature when nobody said whether the press landed", () => {
    // **THE FAIL-CLOSED DEFAULT, PINNED.** `clickCompleted` is documented as
    // treating `undefined` as "did not complete", and a documented safety
    // property with no test is a comment wider than its code -- the exact
    // shape ./bot-check.ts's own header already warns about ("a safety
    // control is allowed to be narrow; it is not allowed to be wider than
    // its own description").
    //
    // FOUND AS A MUTANT SURVIVOR in the review-fix pass: relaxing
    // `clickCompleted === true` to `!== false` left the whole suite green,
    // because every other call site -- production and test alike -- passes
    // an explicit boolean, so nothing reached the branch with the value
    // absent. The next caller to forget it is who this protects.
    //
    // NOTE WHAT IS OMITTED BELOW AND NOTHING ELSE: the record is the same
    // one the positive case names a bot check for.
    const verdict = decideSubmitVerdict({
      endpoint: DECLARED,
      observed: botCheckRecord(),
      page: CLEAN_PAGE,
    });
    expect(verdict.kind === "unknown" && verdict.detail).toMatch(
      /no request matched this application system's submit endpoint/,
    );
    expect(verdict.kind === "unknown" && verdict.detail).not.toMatch(/bot check/);
  });

  it("REFUSES the signature when the bot-check call was not FIRST", () => {
    // CONDITION 2 OF THE SIGNATURE. What was measured is a challenge call
    // ahead of everything else; a challenge host appearing later in a
    // record is something else (a widget loading after a transition, say)
    // and is deliberately not claimed.
    const verdict = decideSubmitVerdict({
      endpoint: DECLARED,
      observed: [
        observed({ ...TRACKING_CALL, status: 200, matchedSubmitEndpoint: false }),
        observed({ ...HCAPTCHA_CALL, status: null, matchedSubmitEndpoint: false }),
      ],
      page: CLEAN_PAGE,
      clickCompleted: true,
    });
    expect(verdict.kind === "unknown" && verdict.detail).toMatch(
      /no request matched this application system's submit endpoint \(2 non-GET request\(s\) were seen\)/,
    );
    expect(verdict.kind === "unknown" && verdict.detail).not.toMatch(/bot check/);
  });

  it("REFUSES the signature for a request the PRESS did not cause", () => {
    // CONDITION 2 AGAIN, AND THIS IS THE ONE THAT MATTERS MOST. Since
    // ticket 35b79cd the filled page is held open, live, for up to the
    // session TTL -- so a challenge vendor's heartbeat fired while the
    // user reads the form sits in the record AHEAD of anything the press
    // did. `postClickFrom` is where the press's own requests begin, and
    // without it this exact record reads as "a bot check answered your
    // press" when what the press produced was one unrelated beacon.
    const verdict = decideSubmitVerdict({
      endpoint: DECLARED,
      observed: [
        observed({ ...HCAPTCHA_CALL, status: 200, matchedSubmitEndpoint: false }),
        observed({ ...TRACKING_CALL, status: 200, matchedSubmitEndpoint: false }),
      ],
      postClickFrom: 1,
      page: CLEAN_PAGE,
      clickCompleted: true,
    });
    expect(verdict.kind === "unknown" && verdict.detail).toMatch(
      /no request matched this application system's submit endpoint/,
    );
    expect(verdict.kind === "unknown" && verdict.detail).not.toMatch(/bot check/);
  });

  it("REFUSES the signature when the press produced no requests at all", () => {
    // A dead network, an aborted press, a page that never got as far as
    // asking anything. The honest answer is the shrug.
    const verdict = decideSubmitVerdict({
      endpoint: DECLARED,
      observed: [],
      page: CLEAN_PAGE,
      clickCompleted: true,
    });
    expect(verdict.kind === "unknown" && verdict.detail).toMatch(
      /no request matched this application system's submit endpoint \(0 non-GET request\(s\) were seen\)/,
    );
    expect(verdict.kind === "unknown" && verdict.detail).not.toMatch(/bot check/);
  });

  it("REFUSES a lookalike host, and a Google URL that is not reCAPTCHA's", () => {
    // A WHOLE HOST OR A DOT-PREFIXED SUFFIX OF ONE, and `google.com`
    // additionally carries ../ats/dom-probe.ts's `/recaptcha` path guard,
    // because as a bare request-host suffix it would otherwise match every
    // Google property a page touches.
    //
    // **`nothcaptcha.com` IS THE CASE THIS LOOP WAS MISSING**, and the
    // `fable` review found it by measurement: the two lookalikes below it
    // BOTH end in `evil.test`, so relaxing `endsWith(\`.${suffix}\`)` to
    // `endsWith(suffix)` left the whole suite green while the detector
    // accepted a host no vendor owns. The live code always refused it --
    // this was a coverage hole, not a defect -- and a mutant now dies on it.
    for (const url of [
      "https://nothcaptcha.com/checkcaptcha",
      "https://hcaptcha.com.evil.test/checkcaptcha",
      "https://www.google.com/gen_204?ei=x",
      "https://notrecaptcha.net.evil.test/x",
      "not even a url",
    ]) {
      const verdict = decideSubmitVerdict({
        endpoint: DECLARED,
        observed: [observed({ url, status: 200, matchedSubmitEndpoint: false })],
        page: CLEAN_PAGE,
        clickCompleted: true,
      });
      expect(verdict.kind === "unknown" && verdict.detail).not.toMatch(/bot check/);
    }
    // THE CONTROLS FOR THAT LOOP, without which every line of it would pass
    // against a detector that never fires. Two, because the refusals above
    // turn on two different halves of the rule:
    //
    //   - reCAPTCHA's real path DOES read as a bot check on the very host
    //     `gen_204` is refused on (the path guard);
    //   - the BARE registrable host reads as one too (the `host === suffix`
    //     equality). Without this second case, dropping that equality left
    //     the suite green -- the other surviving mutant the `fable` review
    //     measured. It is a control and a regression test at once: every
    //     URL above is a subdomain or a lookalike, so nothing else here
    //     exercises an exact match.
    for (const [url, host] of [
      ["https://www.google.com/recaptcha/api2/userverify?k=x", "www.google.com"],
      ["https://hcaptcha.com/x", "hcaptcha.com"],
    ] as const) {
      const control = decideSubmitVerdict({
        endpoint: DECLARED,
        observed: [observed({ url, status: 200, matchedSubmitEndpoint: false })],
        page: CLEAN_PAGE,
        clickCompleted: true,
      });
      expect(control.kind === "unknown" && control.detail).toMatch(/bot check/);
      expect(control.kind === "unknown" && control.detail).toContain(host);
    }
  });

  it("REFUSES the signature for an UNCALIBRATED vendor, bot check or not", () => {
    // CONDITION 3 OF THE SIGNATURE, and the reason it is a condition:
    // "none of them matched the submit endpoint" is not a fact about a
    // vendor whose submit endpoint is unknown -- there is nothing to
    // match against. Greenhouse and Ashby are uncalibrated today, so they
    // keep the honest shrug until one real application calibrates them.
    const verdict = decideSubmitVerdict({
      endpoint: { kind: "uncalibrated", reason: "not measured" },
      observed: botCheckRecord(),
      page: CLEAN_PAGE,
      clickCompleted: true,
    });
    expect(verdict.kind === "unknown" && verdict.detail).toMatch(/no measured submit endpoint/);
    expect(verdict.kind === "unknown" && verdict.detail).not.toMatch(/bot check/);
  });

  it("REFUSES the signature when a request DID reach the submit endpoint", () => {
    // A bot check that fired FIRST and a submit that went through anyway
    // is a submitted application, not a blocked one. Condition 1 of §5.4
    // found its match, so the signature's branch is never entered.
    const verdict = decideSubmitVerdict({
      endpoint: DECLARED,
      observed: [
        observed({ ...HCAPTCHA_CALL, status: 200, matchedSubmitEndpoint: false }),
        observed(),
      ],
      page: CLEAN_PAGE,
      clickCompleted: true,
    });
    expect(verdict.kind).toBe("submitted");
  });

  // ---- Condition 2: the response.
  it("asks the employer-answered question for a 4xx, and NEVER reports failure", () => {
    // The two-verdict rule, which is the expensive half of §5.4: a
    // Cloudflare 502 over a STORED application is indistinguishable from a
    // rejection, so neither may be read as "safely not submitted".
    const verdict = decideSubmitVerdict({
      endpoint: DECLARED,
      observed: [observed({ status: 422 })],
      page: CLEAN_PAGE,
    });
    expect(verdict.kind).toBe("unknown");
    expect(verdict.kind === "unknown" && verdict.httpStatus).toBe(422);
  });

  it("carries the status for a 5xx too -- the Cloudflare case the rule is priced for", () => {
    const verdict = decideSubmitVerdict({
      endpoint: DECLARED,
      observed: [observed({ status: 504 })],
      page: CLEAN_PAGE,
    });
    expect(verdict.kind).toBe("unknown");
    expect(verdict.kind === "unknown" && verdict.httpStatus).toBe(504);
  });

  it("accepts a 3xx ONLY when its Location is the declared confirmation URL", () => {
    const toThanks = decideSubmitVerdict({
      endpoint: DECLARED,
      observed: [observed({ status: 303, location: "https://jobs.lever.co/acme/123/thanks" })],
      page: CLEAN_PAGE,
    });
    expect(toThanks.kind).toBe("submitted");

    // The bug condition 2 exists to prevent: a redirect to an ERROR page
    // satisfies "any 3xx on the matched endpoint" just as happily.
    const toError = decideSubmitVerdict({
      endpoint: DECLARED,
      observed: [observed({ status: 302, location: "https://jobs.lever.co/acme/123/error" })],
      page: CLEAN_PAGE,
    });
    expect(toError.kind).toBe("unknown");
    expect(toError.kind === "unknown" && toError.detail).toMatch(/does not recognise/);
  });

  it("treats a 3xx as unknown for a vendor that declared no confirmation URL", () => {
    const endpoint: SubmitEndpoint = {
      kind: "declared",
      derivedFrom: "a test",
      matcher: {
        method: "POST",
        originPattern: /^https:\/\/jobs\.lever\.co$/,
        pathPattern: /\/apply\/?$/,
      },
    };
    const verdict = decideSubmitVerdict({
      endpoint,
      observed: [observed({ status: 303, location: "https://jobs.lever.co/acme/123/thanks" })],
      page: CLEAN_PAGE,
    });
    // "Absent means no redirect is ever evidence for this vendor."
    expect(verdict.kind).toBe("unknown");
  });

  // ---- Condition 3: the page.
  it("rejects a clean 2xx with the form still on screen", () => {
    const verdict = decideSubmitVerdict({
      endpoint: DECLARED,
      observed: [observed()],
      page: { ...CLEAN_PAGE, formPresent: true },
    });
    expect(verdict.kind).toBe("unknown");
    expect(verdict.kind === "unknown" && verdict.detail).toMatch(/still on screen/);
  });

  it("rejects a form-gone page that reads as an error", () => {
    // The real hole §5.4 found in its own first draft: "a failed submit
    // that returns a matched 2xx with an error body and re-renders the page
    // as an error screen removes the form and would have satisfied this
    // condition."
    const verdict = decideSubmitVerdict({
      endpoint: DECLARED,
      observed: [observed()],
      page: { ...CLEAN_PAGE, errorPhrase: "something went wrong" },
    });
    expect(verdict.kind).toBe("unknown");
    expect(verdict.kind === "unknown" && verdict.detail).toMatch(/reads as an error/);
  });

  it("distinguishes 'this vendor has no assertion' from 'its assertion failed'", () => {
    // null vs false. Conflating them is how an un-studied vendor's missing
    // confirmation selector turns into a failed confirmation, and -- worse
    // in the other direction -- how a vendor whose confirmation page never
    // appeared gets read as a success because the form happened to be gone.
    const noAssertion = decideSubmitVerdict({
      endpoint: DECLARED,
      observed: [observed()],
      page: { formPresent: false, errorPhrase: null, confirmationFound: null },
    });
    expect(noAssertion.kind).toBe("submitted");

    const assertionFailed = decideSubmitVerdict({
      endpoint: DECLARED,
      observed: [observed()],
      page: { formPresent: false, errorPhrase: null, confirmationFound: false },
    });
    expect(assertionFailed.kind).toBe("unknown");
    expect(assertionFailed.kind === "unknown" && assertionFailed.detail).toMatch(
      /confirmation page never appeared/,
    );
  });

  it("lets a vendor's own confirmation assertion carry condition 3 on its own", () => {
    // "A vendor confirmation assertion satisfies condition 3 most
    // strongly": with one found, neither the form's presence nor the error
    // vocabulary is consulted -- a confirmation page that says "try again
    // if you don't hear from us" is still a confirmation page.
    const verdict = decideSubmitVerdict({
      endpoint: DECLARED,
      observed: [observed()],
      page: { formPresent: true, errorPhrase: "try again", confirmationFound: true },
    });
    expect(verdict.kind).toBe("submitted");
  });
});

// ==========================================================================
// 2. Design §6.3's visible challenge, pure half.
// ==========================================================================

describe("a visible, rendered challenge (design §6.3)", () => {
  it("needs BOTH dimensions to clear the threshold", () => {
    // A 300x0 container is a collapsed placeholder, which §6.3 hands to the
    // destination policy, not to the unconditional pause. An `||` here
    // would stop every Greenhouse application whose captcha had not drawn.
    expect(
      decideRenderedChallenge([
        { selector: "html > body", marker: ".h-captcha", width: 304, height: 0 },
      ]).kind,
    ).toBe("none");
    expect(
      decideRenderedChallenge([
        { selector: "html > body", marker: ".h-captcha", width: 304, height: 78 },
      ]).kind,
    ).toBe("rendered");
  });

  it("ignores a 1x1 invisible-check placeholder and catches a real widget", () => {
    expect(
      decideRenderedChallenge([{ selector: "a", marker: "[data-sitekey]", width: 1, height: 1 }])
        .kind,
    ).toBe("none");
    expect(RENDERED_CHALLENGE_MIN_PX).toBeGreaterThan(1);
  });

  it("is `none` for a form with no challenge at all", () => {
    expect(decideRenderedChallenge([]).kind).toBe("none");
  });

  // ------------------------------------------------------------------
  // The two SENTENCES, which are user-facing and were one sentence until
  // the `fable` review of this ticket measured the mid-fill pause
  // claiming "stopped without typing anything into it" while the
  // first-name box held `Testy Fixture`.
  // ------------------------------------------------------------------

  const decision = {
    challenges: [{ selector: "html > body", marker: ".h-captcha", width: 304, height: 78 }],
  };

  it("says ApplyBot typed nothing ONLY on the pre-fill path", () => {
    expect(challengePauseSummary(decision)).toMatch(/without typing anything into it/);
    // The mid-fill sentence must never make that claim, in any wording:
    // by the time it is reached, step 7 has written every `fill` entry.
    for (const count of [0, 1, 2, 12]) {
      expect(midFillChallengePauseSummary(decision, count)).not.toMatch(/typing anything into it/);
      expect(midFillChallengePauseSummary(decision, count)).not.toMatch(/without typing/);
    }
  });

  it("tells the user their answers are in the page, and how many", () => {
    expect(midFillChallengePauseSummary(decision, 12)).toBe(
      'This application showed a "prove you\'re human" check (.h-captcha) while the form ' +
        "was being filled in, so ApplyBot stopped without submitting it -- though it had " +
        "already typed 12 answers into the page.",
    );
    expect(midFillChallengePauseSummary(decision, 1)).toMatch(/already typed one answer into/);
    // The zero case is REACHABLE -- a plan whose every entry is `skip`
    // reaches the end-of-fill check having written nothing -- so it gets
    // its own true clause rather than "0 answers".
    expect(midFillChallengePauseSummary(decision, 0)).toMatch(
      /had not typed anything into the page yet/,
    );
    expect(midFillChallengePauseSummary(decision, 0)).not.toMatch(/\b0 answers\b/);
  });

  it("keeps both sentences on the markers-not-content rule", () => {
    // Both carry the selector this repo wrote and nothing the page said.
    const two = {
      challenges: [
        { selector: "a", marker: ".h-captcha", width: 304, height: 78 },
        { selector: "b", marker: "iframe hcaptcha.com", width: 400, height: 580 },
        { selector: "c", marker: ".h-captcha", width: 9, height: 9 },
      ],
    };
    for (const summary of [challengePauseSummary(two), midFillChallengePauseSummary(two, 3)]) {
      expect(summary).toContain(".h-captcha, iframe hcaptcha.com");
      expect(summary).toMatch(/prove you're human/);
    }
  });
});

// ==========================================================================
// 3. §5.2's one irreversible action, against a real browser and a real
//    server.
// ==========================================================================

/**
 * A form whose every control the plan can answer from stored preferences,
 * so `fill` has something to fill and `submit` has something to send. Its
 * action is a parameter because each test wants a different server answer.
 */
function formPosting(action: string): string {
  return `<!doctype html><html lang="en">
<head><meta charset="utf-8"><title>Apply</title></head>
<body><h1>Apply</h1>
<form id="application-form" method="POST" action="${action}">
  <div class="field"><label for="first_name">First Name *</label><input id="first_name" name="first_name" type="text" required></div>
  <div class="field"><label for="last_name">Last Name *</label><input id="last_name" name="last_name" type="text" required></div>
  <div class="field"><label for="email">Email *</label><input id="email" name="email" type="email" required></div>
  <button type="submit">Submit application</button>
</form></body></html>`;
}

/** The same form plus a script that POSTs telemetry and nothing else. */
function telemetryOnlyForm(telemetryPath: string): string {
  return formPosting("/never-reached").replace(
    "</form>",
    `</form><script>
  document.getElementById('application-form').addEventListener('submit', function (event) {
    // The real submit is BLOCKED -- page-side validation, say -- and a
    // beacon answers 200. Design §5.4's own example of why one 2xx is not
    // enough, as a real page rather than as a unit-test fixture.
    event.preventDefault();
    fetch(${JSON.stringify(telemetryPath)}, { method: 'POST', body: 'x' });
  });
</script>`,
  );
}

/**
 * A form that renders its challenge only once the user starts typing.
 *
 * THE CASE `plan`'s CHECK CANNOT SEE, and the reason the same rule is asked
 * twice: on the committed `captcha-visible.html` the widget is there before
 * anything is touched, so `plan` refuses and `fill` never runs. A vendor
 * that draws its challenge in response to the form being filled -- which is
 * what a risk-scored hCaptcha does -- gets past `plan` honestly. Found as a
 * MUTANT SURVIVOR: deleting the end-of-`fill` check passed the whole suite
 * until this page existed.
 */
const CHALLENGE_ON_INPUT_FORM = formPosting("/submit/clean").replace(
  "</form>",
  `</form><script>
  document.getElementById('application-form').addEventListener('input', function () {
    if (document.querySelector('.h-captcha')) return;
    const widget = document.createElement('div');
    widget.className = 'h-captcha';
    widget.setAttribute('style', 'width:304px;height:78px;display:block');
    document.getElementById('application-form').appendChild(widget);
  }, { once: false });
</script>`,
);

/**
 * THE SAME PAGE WITH ONE OPTIONAL FREE-TEXT BOX, which the real plan turns
 * into a `skip` entry (never-answer item: ApplyBot does not write in the
 * user's own words) because it is not required and nothing claims it.
 *
 * WHY A SECOND PAGE EXISTS FOR ONE EXTRA FIELD. `fill`'s mid-fill pause
 * counts `filled` -- the entries step 7 actually WROTE -- and on every
 * other page in this file every entry is a `fill`, so `filled.length` and
 * `prepared.plan.entries.length` are the same number and the distinction
 * the count exists for is unpinned. The `fable` re-review of 98c9697
 * measured exactly that: mutating `filled.length` to
 * `prepared.plan.entries.length` left the whole suite green. Here the two
 * differ by one, so the mutation reddens.
 */
const CHALLENGE_ON_INPUT_WITH_SKIP_FORM = CHALLENGE_ON_INPUT_FORM.replace(
  '  <button type="submit">Submit application</button>',
  `  <div class="field"><label for="why_us">Why do you want to work here?</label><textarea id="why_us" name="why_us"></textarea></div>
  <button type="submit">Submit application</button>`,
);

/**
 * THE STANDARD INVISIBLE-reCAPTCHA BADGE, and nothing else: the floating
 * `div.grecaptcha-badge` every invisible integration appends on EVERY page
 * load, 256x60, holding an `api2/anchor?...&size=invisible` frame and the
 * response textarea. No challenge is being shown to anybody here.
 *
 * NOT A COMMITTED FIXTURE, deliberately: the markup has to name
 * `www.google.com` for the frame-host rule to see it at all, and a
 * committed edge-case page carrying a live third-party URL is one any
 * future test could load and quietly fetch. Served from the local
 * recording server instead, and every test that opens it aborts
 * google.com at the browser (see `openBadgePage`) and asserts the abort
 * fired -- the positive control that proves the request never left.
 *
 * The `.g-recaptcha` div is included at its real collapsed size because
 * that is what the page actually carries; `RENDERED_CHALLENGE_MIN_PX`
 * already handles it and that is not what this page is testing.
 */
const RECAPTCHA_BADGE_MARKUP = `
<div class="g-recaptcha" data-sitekey="not-a-real-sitekey" data-size="invisible" style="width:0;height:0"></div>
<div class="grecaptcha-badge" data-style="bottomright"
     style="width:256px;height:60px;position:fixed;visibility:visible;display:block;right:14px;bottom:14px">
  <div class="grecaptcha-logo">
    <iframe title="reCAPTCHA" width="256" height="60" role="presentation" frameborder="0" scrolling="no"
            src="https://www.google.com/recaptcha/api2/anchor?ar=1&amp;k=not-a-real-sitekey&amp;co=bG9jYWw&amp;hl=en&amp;v=not-a-real-version&amp;size=invisible&amp;cb=notarealcb"></iframe>
  </div>
  <div class="grecaptcha-error"></div>
  <textarea id="g-recaptcha-response" name="g-recaptcha-response" class="g-recaptcha-response"
            style="width:250px;height:40px;display:none"></textarea>
</div>`;

/**
 * The SAME page once reCAPTCHA has actually decided to challenge this
 * visitor: the `api2/bframe` overlay, which reCAPTCHA appends to its own
 * top-level div OUTSIDE the badge. This is the control for the badge skip
 * -- the skip must not reach the thing a human is being asked to solve.
 */
const RECAPTCHA_BFRAME_MARKUP = `
<div style="position:fixed;z-index:2000000000;left:0;top:0;visibility:visible;display:block">
  <iframe title="recaptcha challenge expires in two minutes"
          src="https://www.google.com/recaptcha/api2/bframe?hl=en&amp;v=not-a-real-version&amp;k=not-a-real-sitekey"
          style="width:400px;height:580px;visibility:visible;display:block"></iframe>
</div>`;

/**
 * And the VISIBLE reCAPTCHA v2 checkbox: the widget §6.3's unconditional
 * row is actually about. Its anchor frame declares `size=normal`, which is
 * the single character of difference the badge skip turns on.
 */
const RECAPTCHA_CHECKBOX_MARKUP = `
<div class="g-recaptcha" data-sitekey="not-a-real-sitekey" style="width:304px;height:78px;display:block">
  <div><div>
    <iframe title="reCAPTCHA" width="304" height="78" frameborder="0" scrolling="no"
            src="https://www.google.com/recaptcha/api2/anchor?ar=1&amp;k=not-a-real-sitekey&amp;co=bG9jYWw&amp;hl=en&amp;v=not-a-real-version&amp;size=normal&amp;cb=notarealcb"></iframe>
  </div></div>
</div>`;

/**
 * A VISIBLE hCAPTCHA WIDGET FRAME WHOSE QUERY SAYS `size=invisible`, and
 * it is a page no employer serves today: hCaptcha's own parameters ride
 * the URL FRAGMENT, so this exact shape is not reachable in the wild.
 *
 * IT IS HERE BECAUSE THE FIRST VERSION OF THE BADGE SKIP WAS NOT
 * HOST-BOUND. `dom-probe.ts` ran `if (invisibleAnchor) continue;` ahead of
 * the host loop, so ANY iframe on ANY challenge host whose path ended
 * `/anchor` with that parameter was skipped -- the `fable` re-review
 * measured this very markup going from `rendered` to `none`. The comment
 * above the constant said "one vendor" while the code said all four. A
 * safety control is allowed to be narrow; it is not allowed to be wider
 * than its own description, and the only thing that keeps the two honest
 * is a test on the far side of the boundary.
 *
 * Deliberately carries NO `.h-captcha` class, so the frame-host rule is
 * the only thing that can catch it.
 */
const HCAPTCHA_INVISIBLE_ANCHOR_MARKUP = `
<div style="display:block;visibility:visible">
  <iframe title="widget containing checkbox for hCaptcha security challenge"
          src="https://newassets.hcaptcha.com/captcha/v1/not-a-real-version/static/hcaptcha-checkbox/anchor?size=invisible&amp;sitekey=not-a-real-sitekey"
          style="width:304px;height:78px;display:block;visibility:visible"></iframe>
</div>`;

function formWithMarkupBeforeBody(markup: string): string {
  return formPosting("/submit/clean").replace("</body>", `${markup}</body>`);
}

/**
 * TICKET af267d5: A FORM WHOSE PRESS INVOKES A BOT CHECK INSTEAD OF
 * SUBMITTING, which is what all three of Nicole's 2027-01-01 runs did.
 *
 * `preventDefault` and then a POST to the challenge vendor's API, followed
 * by one tracking beacon -- the measured shape, minus nine more beacons.
 * NOTHING reaches the form's own action, which is the third condition of
 * the signature expressed as a page rather than as a record.
 *
 * THE VENDOR HOST IS ABORTED AT THE BROWSER by `openWithBotCheckAborted`
 * and the abort is asserted, exactly as `openChallengePage` does for the
 * badge pages below and for the same reason: a test that reaches hCaptcha
 * for real is a test that changed the world to look at it. The request is
 * still RECORDED -- Playwright emits `request` for a routed request and
 * `requestfailed` on the abort, which leaves `status: null`, which is also
 * what the real runs recorded.
 *
 * CHAINED, not fired side by side: the beacon starts in the first fetch's
 * `.then`, so "the challenge call came first" is a property of the fixture
 * and not of whichever promise the event loop happened to serve first.
 */
const BOT_CHECK_AT_SUBMIT_FORM = formPosting("/submit/clean").replace(
  "</form>",
  `</form><script>
  document.getElementById('application-form').addEventListener('submit', function (event) {
    event.preventDefault();
    fetch('https://api.hcaptcha.com/checkcaptcha', { method: 'POST', body: 'x' })
      .catch(function () {})
      .then(function () {
        return fetch('/tracking/beacon', { method: 'POST', body: 'x' }).catch(function () {});
      });
  });
</script>`,
);

/**
 * THE CONTROL FOR IT, and the more important of the two pages: a press that
 * fails for a reason that is NOT a bot check. One local beacon to a path
 * the adapter's matcher does not cover, and nothing else.
 *
 * Used twice below -- once on its own, and once with a challenge call
 * injected BEFORE the press to stand in for what a held page's own scripts
 * do while the user reads it. Both must keep the generic sentence.
 */
const PRESS_REACHES_NOTHING_FORM = formPosting("/submit/clean").replace(
  "</form>",
  `</form><script>
  document.getElementById('application-form').addEventListener('submit', function (event) {
    event.preventDefault();
    fetch('/tracking/beacon', { method: 'POST', body: 'x' }).catch(function () {});
  });
</script>`,
);

const SUBMIT_PAGES: Record<string, string> = {
  "/challenge-on-input": CHALLENGE_ON_INPUT_FORM,
  "/bot-check-at-submit": BOT_CHECK_AT_SUBMIT_FORM,
  "/press-reaches-nothing": PRESS_REACHES_NOTHING_FORM,
  "/challenge-on-input-with-skip": CHALLENGE_ON_INPUT_WITH_SKIP_FORM,
  "/hcaptcha-invisible-anchor": formWithMarkupBeforeBody(HCAPTCHA_INVISIBLE_ANCHOR_MARKUP),
  "/invisible-badge": formWithMarkupBeforeBody(RECAPTCHA_BADGE_MARKUP),
  "/invisible-badge-challenged": formWithMarkupBeforeBody(
    RECAPTCHA_BADGE_MARKUP + RECAPTCHA_BFRAME_MARKUP,
  ),
  "/recaptcha-checkbox": formWithMarkupBeforeBody(RECAPTCHA_CHECKBOX_MARKUP),
  "/clean": formPosting("/submit/clean"),
  "/rejected": formPosting("/submit/rejected"),
  "/hangs": formPosting("/submit/hangs"),
  "/error-page": formPosting("/submit/error-page"),
  "/telemetry": telemetryOnlyForm("/submit/telemetry"),
};

const HANG_MS = 60_000;

function submitRoute(method: string, pathname: string): FixtureRoute {
  if (method === "GET") {
    const body = SUBMIT_PAGES[pathname];
    if (body !== undefined) return { body };
    return { status: 404, contentType: "text/plain", body: "not found" };
  }
  switch (pathname) {
    case "/submit/clean":
      return { body: "<!doctype html><title>Thanks</title><p>Thanks for applying.</p>" };
    case "/submit/rejected":
      return { status: 422, body: "<!doctype html><title>No</title><p>Not accepted.</p>" };
    case "/submit/hangs":
      // Longer than any wait in this file, so the timeout is proved on its
      // own terms rather than by racing the server.
      return { body: "<!doctype html><title>Eventually</title>", delayMs: HANG_MS };
    case "/submit/error-page":
      return {
        body: "<!doctype html><title>Oh no</title><p>Something went wrong with your application.</p>",
      };
    default:
      return { body: "<!doctype html><title>Received</title>" };
  }
}

/**
 * An adapter whose declared submit matcher points at the fixture server.
 *
 * WHY A TEST ADAPTER AND NOT A REAL ONE. Lever is the only shipped adapter
 * with a declared matcher, and its `originPattern` is
 * `^https://jobs(\.eu)?\.lever\.co$` -- a local fixture server can never
 * match it, so the POSITIVE verdict is unreachable through any real
 * adapter in any test, forever. The alternative is loosening a shipped
 * adapter's matcher to admit localhost, which would ship. This builds the
 * same SHAPE against the server's real origin and leaves every shipped
 * adapter untouched; the shipped adapters' own declarations are pinned by
 * test/applybot-ats-resolution.test.ts.
 */
function adapterFor(origin: string, overrides: Partial<AtsAdapter> = {}): AtsAdapter {
  return {
    vendor: null,
    hostPatterns: [],
    fingerprintSelectors: [],
    applyFormLocation: { kind: "same-page" },
    domRules: { formRootSelectors: ["form#application-form"] },
    submit: {
      kind: "declared",
      derivedFrom: "the fixture server's own form action",
      matcher: {
        method: "POST",
        originPattern: new RegExp(`^${origin.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`),
        pathPattern: /^\/submit\//,
      },
    },
    ...overrides,
  };
}

function fakeJob(overrides: Partial<ClaimedApplyJob> = {}): ClaimedApplyJob {
  return {
    id: "00000000-0000-4000-8000-000000000001",
    userId: "00000000-0000-4000-8000-000000000002",
    applicationId: "00000000-0000-4000-8000-000000000003",
    leaseId: "00000000-0000-4000-8000-000000000004",
    attempt: 1,
    jobUrl: null,
    // `a492791`: see test/applybot-plan-and-fill.test.ts's `fakeJob`.
    origin: "user",
    ...overrides,
  };
}

function preferences(): ApplicationPreferences {
  return {
    ...DEFAULT_APPLICATION_PREFERENCES,
    firstName: "Testy",
    lastName: "Fixture",
    email: "testy@example.invalid",
    authorizedToWorkInUs: true,
    resumeUploadConsent: true,
  };
}

/** A layer-4 reading that agrees with layer 3 on everything it claimed. */
function agreeingMapper(): FieldMapper {
  return {
    async map({ inventory }) {
      return {
        status: "mapped",
        mappings: claimStructuralAll(inventory.controls).map((claim) => ({
          controlId: claim.controlId,
          action: "fill" as const,
          preferenceKey: claim.preferenceKey,
          polarity: claim.polarity,
        })),
      };
    },
  };
}

interface Recorded {
  observations: ApplyBotSubmitObservation[];
}

function testDeps(recorded: Recorded, failObservationWrite = false): SubmissionDependencies {
  return {
    fieldMapper: agreeingMapper(),
    maxAnnualSalaryUsd: 10_000_000,
    async loadAnswers() {
      return { preferences: preferences(), disclosures: null };
    },
    async chooseResume() {
      return { kind: "none" };
    },
    // Ticket 551ddf0. Nothing in this file pauses and resumes, so every job
    // here is on its first plan and has been asked nothing.
    async loadPriorAnswers() {
      return [];
    },
    // Ticket 6aff263. No user in this file has ticked "save this answer for
    // future applications", so there is nothing to reuse and nothing to
    // count -- a `recordSavedAnswerUses` CALL with a non-empty list would
    // itself be a finding here, which the throw below states.
    async loadSavedAnswers() {
      return [];
    },
    async employerName() {
      return null;
    },
    async recordSavedAnswerUses(_context, questionTexts) {
      if (questionTexts.length > 0) {
        throw new Error("no job in this file fills from a saved answer");
      }
    },
    async loadResumeFile() {
      return null;
    },
    async postedSalaryRange() {
      return null;
    },
    async recordPlan() {},
    async recordSubmitObservation(_job, observation) {
      if (failObservationWrite) throw new Error("the database is down");
      recorded.observations.push(observation);
    },
    async userPresence() {
      return "present";
    },
  };
}

/**
 * Builds a `PreparedApplication` from the REAL production pieces, with the
 * test adapter above standing in for a vendor whose endpoint is known. The
 * same shape test/applybot-plan-and-fill.test.ts's `prepare` uses, and for
 * the same reason it documents: `plan` will not permit filling for any
 * destination in this repo, and it must not.
 */
async function prepare(page: Page, adapter: AtsAdapter): Promise<PreparedApplication> {
  const { inventory, handles } = await readFieldInventory(page, adapter);
  const plan = buildFillPlan({
    inventory,
    preferences: preferences(),
    disclosures: null,
    postedSalaryRange: null,
    resume: null,
    maxAnnualSalaryUsd: 10_000_000,
    structuralClaims: claimStructuralAll(inventory.controls),
    semantic: await agreeingMapper().map({ inventory }),
    priorAnswers: [],
    savedAnswers: [],
    employerName: null,
  });
  const submit = await locateSubmitControl(page, adapter);
  if (submit.kind !== "resolved") {
    throw new Error(`fixture's submit control did not resolve: ${JSON.stringify(submit)}`);
  }
  const record = {
    version: 1 as const,
    applyFormUrl: page.url(),
    vendor: adapter.vendor,
    destination: { policy: "automate" as const, reason: "test" },
    fillPermission: { permitted: true as const },
    resume: null,
    submitControlLabel: submit.control.label,
    plan,
  };
  return {
    job: fakeJob({ jobUrl: page.url() }),
    applyFormUrl: page.url(),
    vendor: adapter.vendor,
    adapter,
    inventory,
    handles,
    plan,
    resume: null,
    submitControl: submit.control,
    record,
  };
}

describe("`submit` clicks once and reports what it can prove (design §5.2, §5.4)", () => {
  /**
   * How many POSTs this server has seen at `path`, so every count below is
   * a DELTA. The fixture server accumulates across tests in this file --
   * measured, after an absolute `toHaveLength(1)` passed only because its
   * test happened to run first.
   */
  function posts(path: string): number {
    return server.requestsTo("POST", path).length;
  }

  let browser: Browser;
  let server: FixtureServer;
  let adapter: AtsAdapter;

  beforeAll(async () => {
    browser = await chromium.launch({ headless: true });
    server = await startFixtureServer(submitRoute);
    adapter = adapterFor(server.origin);
  }, 120_000);

  afterAll(async () => {
    await server?.close();
    await browser?.close();
  });

  async function openAndFill(
    path: string,
    options: { adapter?: AtsAdapter; recorded?: Recorded } = {},
  ): Promise<{ page: Page; prepared: PreparedApplication; deps: SubmissionDependencies }> {
    const used = options.adapter ?? adapter;
    const recorded = options.recorded ?? { observations: [] };
    const deps = testDeps(recorded);
    const page = await browser.newPage();
    await page.goto(`${server.origin}${path}`, { waitUntil: "load" });
    const prepared = await prepare(page, used);
    const outcome = await createFillStep({ deps })(page, prepared.job, prepared);
    // `"hold"` SINCE TICKET 35b79cd, and it is the same claim it always was:
    // `fill` ran to its end without pausing. What changed is what the worker
    // does next -- it holds the page open for the user to press Submit
    // rather than pressing it itself. Every test below then calls
    // `createSubmitStep` DIRECTLY, which is exactly what her press does, so
    // this file's subject is unaffected.
    expect(outcome.kind).toBe("hold");
    return { page, prepared, deps };
  }

  it("sends exactly one POST and reports SUBMITTED on a clean 2xx", async () => {
    const recorded: Recorded = { observations: [] };
    const before = posts("/submit/clean");
    const { page, prepared, deps } = await openAndFill("/clean", { recorded });
    try {
      await createSubmitStep({ deps, observationTimeoutMs: 15_000 })(page, prepared.job, prepared);
      // THE WHOLE SAFETY STORY IN ONE ASSERTION: one click, one request.
      expect(posts("/submit/clean") - before).toBe(1);
      // A clean positive writes NO observation record -- §5.4 asks for it
      // "on any outcome other than a clean positive", and a record on every
      // job would bury the ones an operator has to read.
      expect(recorded.observations).toEqual([]);
      // The user's data really did go in (this is the end-to-end part):
      // the server parsed the fields off the wire.
      const request = server.lastRequest("POST", "/submit/clean");
      expect(Object.keys(request?.fields ?? {}).sort()).toEqual([
        "email",
        "first_name",
        "last_name",
      ]);
    } finally {
      await page.close();
    }
  }, 120_000);

  it("throws the employer-answered reason on a 422, and still clicked only once", async () => {
    const recorded: Recorded = { observations: [] };
    const { page, prepared, deps } = await openAndFill("/rejected", { recorded });
    try {
      const error = await createSubmitStep({ deps, observationTimeoutMs: 15_000 })(
        page,
        prepared.job,
        prepared,
      ).catch((err: unknown) => err);

      expect(error).toBeInstanceOf(ApplySubmitBoundaryError);
      const boundary = error as ApplySubmitBoundaryError;
      // §5.4's third reason string, which had no writer before this ticket.
      expect(boundary.boundaryReason).toMatch(/answered 422/);
      expect(boundary.boundaryReason).toMatch(/did not retry/);
      // And NOT the two-verdict rule's forbidden reading: nothing anywhere
      // says this was safely not submitted.
      expect(boundary.boundaryReason).not.toMatch(/not submitted/i);
      expect(posts("/submit/rejected")).toBe(1);

      // §5.4's observation record, which is how a vendor gets calibrated.
      expect(recorded.observations).toHaveLength(1);
      const record = recorded.observations[0];
      expect(record.version).toBe(1);
      expect(record.requests).toEqual([
        expect.objectContaining({
          method: "POST",
          url: `${server.origin}/submit/rejected`,
          status: 422,
          matchedSubmitEndpoint: true,
        }),
      ]);
      // NEVER A BODY. The user's name and email went into that request and
      // must not be in this record -- the one assertion in this file that
      // is about privacy rather than about correctness.
      const serialized = JSON.stringify(record);
      expect(serialized).not.toContain("Testy");
      expect(serialized).not.toContain("Fixture");
      expect(serialized).not.toContain("testy@example.invalid");
    } finally {
      await page.close();
    }
  }, 120_000);

  it("times out into an unknown rather than waiting on a hung employer", async () => {
    const recorded: Recorded = { observations: [] };
    const { page, prepared, deps } = await openAndFill("/hangs", { recorded });
    try {
      const started = Date.now();
      const error = await createSubmitStep({ deps, observationTimeoutMs: 2_000 })(
        page,
        prepared.job,
        prepared,
      ).catch((err: unknown) => err);
      const elapsed = Date.now() - started;

      expect(error).toBeInstanceOf(ApplySubmitBoundaryError);
      // The server answers after 60s; this returned without it, so the
      // bound is this code's and not the server's.
      expect(elapsed).toBeLessThan(HANG_MS / 2);
      expect((error as ApplySubmitBoundaryError).message).toMatch(/never completed/);
      // "I do not know", not "the server said something" -- nothing was said.
      expect((error as ApplySubmitBoundaryError).boundaryReason).toMatch(
        /does not know whether it went through/,
      );
      expect(recorded.observations[0].requests[0].status).toBeNull();
    } finally {
      await page.close();
    }
  }, 120_000);

  it("is not fooled by a telemetry POST when the real submit was blocked", async () => {
    // The adapter's matcher deliberately matches `/submit/*`, and the
    // telemetry beacon posts to `/submit/telemetry` -- i.e. this is the
    // HARD version of the case: the beacon matches the endpoint pattern.
    // What saves it is condition 3, the DOM: the form is still on screen
    // because nothing was ever sent.
    const recorded: Recorded = { observations: [] };
    const { page, prepared, deps } = await openAndFill("/telemetry", { recorded });
    try {
      const error = await createSubmitStep({ deps, observationTimeoutMs: 5_000 })(
        page,
        prepared.job,
        prepared,
      ).catch((err: unknown) => err);

      expect(error).toBeInstanceOf(ApplySubmitBoundaryError);
      expect((error as ApplySubmitBoundaryError).message).toMatch(/still on screen/);
      expect(server.requestsTo("POST", "/never-reached")).toHaveLength(0);
    } finally {
      await page.close();
    }
  }, 120_000);

  it("reads a form-gone page that says 'something went wrong' as unknown", async () => {
    const { page, prepared, deps } = await openAndFill("/error-page");
    try {
      const error = await createSubmitStep({ deps, observationTimeoutMs: 15_000 })(
        page,
        prepared.job,
        prepared,
      ).catch((err: unknown) => err);
      expect(error).toBeInstanceOf(ApplySubmitBoundaryError);
      expect((error as ApplySubmitBoundaryError).message).toMatch(/reads as an error/);
    } finally {
      await page.close();
    }
  }, 120_000);

  it("pauses mid-fill when a challenge appears while the form is being filled", async () => {
    // §6.3's unconditional row, asked the second time. The form is already
    // filled by this point -- that is the §5.0 exposure, accepted as the
    // lesser of two evils, because the alternative is clicking submit
    // underneath a challenge nobody solved.
    const deps = testDeps({ observations: [] });
    const before = posts("/submit/clean");
    const page = await browser.newPage();
    try {
      await page.goto(`${server.origin}/challenge-on-input`, { waitUntil: "load" });
      const prepared = await prepare(page, adapter);
      const outcome = await createFillStep({ deps })(page, prepared.job, prepared);

      expect(outcome.kind).toBe("pause");
      if (outcome.kind !== "pause") return;
      expect(outcome.summary).toMatch(/prove you're human/i);
      expect(outcome.questions[0].kind).toBe("structural");

      // ---- THE SENTENCE, PINNED AGAINST THE PATHS CONVERGING AGAIN.
      // `plan`'s summary is true of `plan` and false here: the form has
      // been filled. THE PAGE IS THE WITNESS -- read the boxes first, so
      // this assertion is anchored on what the employer's page actually
      // holds rather than on which helper happened to be imported.
      const typed = (await page.evaluate(() =>
        Array.prototype.map.call(document.querySelectorAll("input"), (input) => input.value),
      )) as string[];
      expect(typed).toContain("Testy");
      expect(outcome.summary).not.toMatch(/without typing anything into it/);
      expect(outcome.summary).toMatch(
        /already typed 3 answers into the page|already typed one answer into the page/,
      );
      // And the count in the sentence is the number of boxes that really
      // have something in them -- the whole point of taking a count.
      expect(outcome.summary).toContain(
        `already typed ${typed.filter((value) => value !== "").length} answers into the page`,
      );

      // The pause is PRE-SUBMIT and the observer was never attached, so
      // `submit` could not have been called even if the worker tried.
      expect(observerFor(page)).toBeUndefined();
      expect(posts("/submit/clean") - before).toBe(0);
    } finally {
      await page.close();
    }
  }, 120_000);

  it("counts what it WROTE and not what it PLANNED, on a plan holding a skip", async () => {
    // THE PIN THE `fable` RE-REVIEW ASKED FOR, and the reason it is a
    // separate page. `filled` is the subset of entries step 7 actually
    // wrote; `prepared.plan.entries` also holds the ones it deliberately
    // did not. On every other page in this file every entry is a `fill`,
    // so the two counts are the same number and swapping one for the other
    // left all 39 tests green -- "written, not planned" is the whole
    // reason the count exists, and it was unpinned.
    const deps = testDeps({ observations: [] });
    const before = posts("/submit/clean");
    const page = await browser.newPage();
    try {
      await page.goto(`${server.origin}/challenge-on-input-with-skip`, { waitUntil: "load" });
      const prepared = await prepare(page, adapter);

      // The fixture's own precondition, ASSERTED rather than assumed: the
      // real plan did produce a skip beside the fills, so the two counts
      // genuinely differ here.
      const actions = prepared.plan.entries.map((entry) => entry.action);
      expect(actions).toContain("skip");
      const fills = actions.filter((action) => action === "fill").length;
      expect(fills).toBeGreaterThan(0);
      expect(prepared.plan.entries.length).toBeGreaterThan(fills);

      const outcome = await createFillStep({ deps })(page, prepared.job, prepared);
      expect(outcome.kind).toBe("pause");
      if (outcome.kind !== "pause") return;

      // THE PAGE IS THE WITNESS again: the boxes holding something are the
      // boxes step 7 wrote, and that is the number in the user's sentence.
      const typed = (await page.evaluate(() =>
        Array.prototype.map.call(
          document.querySelectorAll("input, textarea"),
          (control) => control.value,
        ),
      )) as string[];
      expect(typed.filter((value) => value !== "")).toHaveLength(fills);
      expect(outcome.summary).toContain(`already typed ${fills} answers into the page`);
      expect(outcome.summary).not.toContain(
        `already typed ${prepared.plan.entries.length} answers into the page`,
      );
      expect(posts("/submit/clean") - before).toBe(0);
    } finally {
      await page.close();
    }
  }, 120_000);

  // ----------------------------------------------------------------------
  // TICKET af267d5, AGAINST A REAL BROWSER AND A REAL SERVER.
  //
  // The pure block above proves what the verdict DECIDES; these three prove
  // that the record a real press produces is the shape it decides on -- and
  // that nothing leaves this machine to find out.
  // ----------------------------------------------------------------------

  /**
   * Opens a page with EVERY hCaptcha host aborted at the browser, and
   * returns the abort log. Asserting that log is non-empty is the positive
   * control: a route that silently failed to match would look exactly like
   * a passing test, while the request went to the vendor for real.
   */
  async function openWithBotCheckAborted(
    path: string,
    recorded: Recorded,
  ): Promise<{
    page: Page;
    prepared: PreparedApplication;
    deps: SubmissionDependencies;
    aborted: string[];
  }> {
    const aborted: string[] = [];
    const opened = await openAndFill(path, { recorded });
    await opened.page.route(/^https:\/\/[a-z0-9.-]*\.?hcaptcha\.com\//, async (route) => {
      aborted.push(route.request().url());
      await route.abort();
    });
    return { ...opened, aborted };
  }

  it("names the submit-time bot check a real press invoked", async () => {
    const recorded: Recorded = { observations: [] };
    const before = posts("/submit/clean");
    const { page, prepared, deps, aborted } = await openWithBotCheckAborted(
      "/bot-check-at-submit",
      recorded,
    );
    try {
      const error = await createSubmitStep({ deps, observationTimeoutMs: 3_000 })(
        page,
        prepared.job,
        prepared,
      ).catch((err: unknown) => err);

      expect(error).toBeInstanceOf(ApplySubmitBoundaryError);
      const boundary = error as ApplySubmitBoundaryError;
      // THE SENTENCE SHE READS, which is the whole ticket.
      expect(boundary.message).toMatch(/a bot check was invoked when Submit was pressed/);
      expect(boundary.message).toContain("api.hcaptcha.com");
      expect(boundary.message).toMatch(
        /none of them matched this application system's submit endpoint/,
      );
      expect(boundary.message).not.toMatch(
        /no request matched this application system's submit endpoint/,
      );
      // THE POSITIVE CONTROL: the vendor really was called and really was
      // stopped here, so the signature is measured and nothing left the box.
      expect(aborted.length).toBeGreaterThan(0);
      expect(aborted[0]).toContain("api.hcaptcha.com");
      // NOTHING REACHED THE EMPLOYER'S SUBMIT ENDPOINT, measured off the
      // fixture server rather than inferred from the verdict.
      expect(posts("/submit/clean") - before).toBe(0);
      // AND THE VERDICT IS STILL "I DO NOT KNOW". §5.4 has no "definitely
      // not submitted" past the press, and naming the bot check must not
      // smuggle one in: this is the reason string the row carries, and it
      // is the same one every other unknown gets.
      expect(boundary.boundaryReason).toMatch(/does not know whether it went through/);

      // §5.4's calibration record carries the same sentence, so an operator
      // reading the row sees what the user was told.
      expect(recorded.observations).toHaveLength(1);
      const record = recorded.observations[0];
      expect(record.verdict).toMatch(/a bot check was invoked/);
      expect(record.requests[0]).toMatchObject({
        method: "POST",
        url: "https://api.hcaptcha.com/checkcaptcha",
        // Aborted, so it never completed -- which is exactly what all three
        // of the real runs recorded for their hCaptcha call.
        status: null,
        matchedSubmitEndpoint: false,
      });
      expect(record.requests).toHaveLength(2);
      expect(record.requests[1].url).toContain("/tracking/beacon");
    } finally {
      await page.close();
    }
  }, 120_000);

  it("does NOT call an unrelated failed press a bot check", async () => {
    // THE TEST THAT MATTERS. Same page shape, same "nothing reached the
    // submit endpoint" outcome, no challenge vendor anywhere -- and the
    // user gets the old honest shrug rather than a confident wrong reason
    // for an application she cannot get back.
    const recorded: Recorded = { observations: [] };
    const { page, prepared, deps } = await openAndFill("/press-reaches-nothing", { recorded });
    try {
      const error = await createSubmitStep({ deps, observationTimeoutMs: 3_000 })(
        page,
        prepared.job,
        prepared,
      ).catch((err: unknown) => err);

      expect(error).toBeInstanceOf(ApplySubmitBoundaryError);
      expect((error as ApplySubmitBoundaryError).message).toMatch(
        /no request matched this application system's submit endpoint/,
      );
      expect((error as ApplySubmitBoundaryError).message).not.toMatch(/bot check/);
      expect(recorded.observations[0].verdict).not.toMatch(/bot check/);
    } finally {
      await page.close();
    }
  }, 120_000);

  it("does NOT blame the press for a challenge call the HELD PAGE made", async () => {
    // THE HOLD, AS A REAL BROWSER. `fill` attached the observer and then --
    // in production -- the page is held open and streamed for up to five
    // minutes with its own scripts running (../src/applybot/held-sessions.ts).
    // This is one such request, made between the attach and the press, and
    // the press that follows fails for an unrelated reason. Reading the
    // record's FIRST entry instead of the press's own slice reports a bot
    // check here, which is the confident-wrong-sentence failure this whole
    // signature is written not to produce.
    const recorded: Recorded = { observations: [] };
    const { page, prepared, deps, aborted } = await openWithBotCheckAborted(
      "/press-reaches-nothing",
      recorded,
    );
    try {
      await page.evaluate(async () => {
        try {
          await fetch("https://api.hcaptcha.com/getcaptcha", { method: "POST", body: "x" });
        } catch {
          // Aborted at the browser. The point is that it was OBSERVED.
        }
      });
      // The control for the premise: the challenge call really is in the
      // record, and really is ahead of the press. Without this the test
      // would pass against a page that never made the call at all.
      expect(aborted.length).toBeGreaterThan(0);
      const seenBeforePress = observerFor(page)?.observed() ?? [];
      expect(seenBeforePress).toHaveLength(1);
      expect(seenBeforePress[0].url).toContain("api.hcaptcha.com");

      const error = await createSubmitStep({ deps, observationTimeoutMs: 3_000 })(
        page,
        prepared.job,
        prepared,
      ).catch((err: unknown) => err);

      expect(error).toBeInstanceOf(ApplySubmitBoundaryError);
      expect((error as ApplySubmitBoundaryError).message).not.toMatch(/bot check/);
      expect((error as ApplySubmitBoundaryError).message).toMatch(
        /no request matched this application system's submit endpoint \(2 non-GET request\(s\) were seen\)/,
      );
    } finally {
      await page.close();
    }
  }, 120_000);

  it("does NOT say a bot check answered a press that never landed", async () => {
    // **F1 OF THE `fable` REVIEW, AS A PERMANENT TEST.** The one way this
    // sentence could lie outright, and the reviewer measured it rather than
    // arguing it: the post-press slice opens at a snapshot taken BEFORE
    // `click` begins its actionability wait, so on a control that can never
    // be actioned -- covered, disabled, moved -- every request the held page
    // makes during that wait lands in the slice with nothing pressed for it.
    //
    // The reproduction is the reviewer's: a fixed overlay so Playwright's
    // actionability check never passes, plus a challenge-vendor POST 700ms
    // later, i.e. comfortably inside the wait. Before the fix this produced
    // "a bot check was invoked when Submit was pressed -- the first of the 1
    // non-GET request(s) the press produced went to api.hcaptcha.com", with
    // the click's own TimeoutError relegated to a trailing parenthetical --
    // on a row that had already spent the application.
    //
    // The honest answer is the one it now gives: the generic sentence, plus
    // the click failure the caller already reported. **And note the failure
    // direction the fix chose: a click that threw AFTER its POST left also
    // gets the shrug now. §5.4 already accepts that -- an unknown is the
    // default -- and a vaguer true sentence is the cheap side of this
    // trade.**
    const recorded: Recorded = { observations: [] };
    const { page, prepared, deps, aborted } = await openWithBotCheckAborted(
      "/press-reaches-nothing",
      recorded,
    );
    try {
      await page.evaluate(() => {
        const cover = document.createElement("div");
        cover.setAttribute(
          "style",
          "position:fixed;inset:0;z-index:9999;background:rgba(0,0,0,0.01)",
        );
        document.body.appendChild(cover);
        // A held-page heartbeat to the vendor, fired while the click is
        // still waiting for a control it will never be able to press.
        setTimeout(() => {
          fetch("https://api.hcaptcha.com/getcaptcha", { method: "POST", body: "x" }).catch(
            () => {},
          );
        }, 700);
      });

      const error = await createSubmitStep({ deps, observationTimeoutMs: 3_000 })(
        page,
        prepared.job,
        prepared,
      ).catch((err: unknown) => err);

      expect(error).toBeInstanceOf(ApplySubmitBoundaryError);
      const message = (error as ApplySubmitBoundaryError).message;
      // THE PREMISE, CONTROLLED. Without these the test would pass against
      // a page that made no vendor call at all, or a click that succeeded:
      // the request really was made and stopped here, it really is the
      // first thing in the post-press slice, and the click really did fail.
      expect(aborted.length).toBeGreaterThan(0);
      expect(aborted[0]).toContain("api.hcaptcha.com");
      expect(recorded.observations[0].requests[0].url).toContain("api.hcaptcha.com");
      expect(message).toMatch(/the click itself also reported/);

      // AND THE VERDICT DOES NOT NAME A BOT CHECK.
      expect(message).not.toMatch(/bot check/);
      expect(message).toMatch(/no request matched this application system's submit endpoint/);
      expect(recorded.observations[0].verdict).not.toMatch(/bot check/);
    } finally {
      await page.close();
    }
  }, 120_000);

  it("REFUSES TO CLICK when no observer is attached", async () => {
    // §5.4's first ordering rule, enforced rather than documented: `fill`
    // attaches the listener before the boundary commits, and a click whose
    // answer nobody is listening for is worse than no click. Proved by
    // preparing WITHOUT running `fill`.
    const deps = testDeps({ observations: [] });
    const before = posts("/submit/clean");
    const page = await browser.newPage();
    try {
      await page.goto(`${server.origin}/clean`, { waitUntil: "load" });
      const prepared = await prepare(page, adapter);
      expect(observerFor(page)).toBeUndefined();
      await expect(createSubmitStep({ deps })(page, prepared.job, prepared)).rejects.toThrow(
        /no submission observer/,
      );
      expect(posts("/submit/clean") - before).toBe(0);
    } finally {
      await page.close();
    }
  }, 120_000);

  it("stops BEFORE clicking when the submit control has moved since `plan`", async () => {
    // Pre-submit, on the safe side: `resolveSubmitControl` re-verifies the
    // one path `plan` produced, and a form that re-rendered its button
    // into something else stops here rather than having whatever is now at
    // that path clicked.
    const deps = testDeps({ observations: [] });
    const page = await browser.newPage();
    try {
      await page.goto(`${server.origin}/clean`, { waitUntil: "load" });
      const prepared = await prepare(page, adapter);
      await createFillStep({ deps })(page, prepared.job, prepared);
      await page.evaluate(() => {
        const button = document.querySelector("#application-form button");
        button?.replaceWith(Object.assign(document.createElement("a"), { textContent: "Apply" }));
      });
      await expect(createSubmitStep({ deps })(page, prepared.job, prepared)).rejects.toThrow(
        /stopped before submitting/,
      );
    } finally {
      await page.close();
    }
  }, 120_000);

  it("still reports the verdict when the observation record cannot be written", async () => {
    // The record is calibration, not the answer. A database failure must
    // not replace "the employer answered 422" with "the database is down".
    const page = await browser.newPage();
    try {
      await page.goto(`${server.origin}/rejected`, { waitUntil: "load" });
      const prepared = await prepare(page, adapter);
      const deps = testDeps({ observations: [] }, true);
      await createFillStep({ deps })(page, prepared.job, prepared);
      const error = await createSubmitStep({ deps, observationTimeoutMs: 15_000 })(
        page,
        prepared.job,
        prepared,
      ).catch((err: unknown) => err);
      expect(error).toBeInstanceOf(ApplySubmitBoundaryError);
      expect((error as ApplySubmitBoundaryError).boundaryReason).toMatch(/answered 422/);
    } finally {
      await page.close();
    }
  }, 120_000);

  it("replaces, rather than stacks, the observer when `fill` runs twice", async () => {
    // `fill` is freely retriable (phase 'filling' is pre-submit), and two
    // sets of listeners on one page would double every recorded request --
    // which condition 1 reads as "2 requests matched", i.e. an unknown on a
    // submission that was fine.
    const page = await browser.newPage();
    try {
      await page.goto(`${server.origin}/clean`, { waitUntil: "load" });
      const prepared = await prepare(page, adapter);
      const deps = testDeps({ observations: [] });
      await createFillStep({ deps })(page, prepared.job, prepared);
      const first = observerFor(page);
      await createFillStep({ deps })(page, prepared.job, prepared);
      const second = observerFor(page);
      expect(second).not.toBe(first);
      await createSubmitStep({ deps, observationTimeoutMs: 15_000 })(page, prepared.job, prepared);
      expect(second?.observed().filter((r) => r.matchedSubmitEndpoint === true)).toHaveLength(1);
    } finally {
      await page.close();
    }
  }, 120_000);

  it("records a GET nowhere and a non-GET's method, URL and status only", async () => {
    const page = await browser.newPage();
    try {
      await page.goto(`${server.origin}/clean`, { waitUntil: "load" });
      const prepared = await prepare(page, adapter);
      const observer = installSubmissionObserver(page, null);
      await page.evaluate(() => fetch("/clean"));
      await page.evaluate(() => fetch("/submit/other", { method: "POST", body: "x" }));
      await expect.poll(() => observer.observed().length, { timeout: 5_000 }).toBeGreaterThan(0);
      // The GET is not in the record at all; §5.4 asks for non-GETs.
      expect(observer.observed().map((entry) => entry.method)).toEqual(["POST"]);
      // `null`, not `false`: no matcher was declared, so "did this match"
      // has no answer. Reporting `false` would read as "we looked and it
      // didn't", which is the uncalibrated-vendor confusion §5.4's
      // `SubmitEndpoint` union exists to prevent.
      expect(observer.observed()[0].matchedSubmitEndpoint).toBeNull();
      expect(Object.keys(observer.observed()[0]).sort()).toEqual([
        "location",
        "matchedSubmitEndpoint",
        "method",
        "status",
        "url",
      ]);
    } finally {
      await page.close();
    }
  }, 120_000);

  // ----------------------------------------------------------------------
  // §6.3's OTHER half: the INVISIBLE-reCAPTCHA BADGE IS NOT A CHALLENGE.
  //
  // Found by the `fable` review of this ticket, and the only thing in it
  // that changed behaviour TODAY: the frame-host rule classified the
  // standard 256x60 `api2/anchor?...size=invisible` badge as a rendered
  // challenge, so `plan` paused before ever reaching the fill-permission
  // decision -- and because that decision is the ONLY thing that makes a
  // `prep_only` job different from a `submit_on_behalf` one, a prep_only
  // job on an invisible-reCAPTCHA page came back `needs_human` instead of
  // succeeding `prepared-only`. (That was written when every destination
  // answered `prepare_only`, which made it the live path for everyone;
  // `fbf4c11` has since retired that table, so it is now the live path for
  // a user who has actually CHOSEN `prep_only` -- which Nicole intends to
  // do while testing, so it is no less live.) §7's table does make a
  // prep_only pause right
  // on a real WIDGET; a badge is not a widget.
  //
  // THE TWO CONTROLS ARE AS IMPORTANT AS THE FIX: the challenge overlay
  // the same vendor draws (`api2/bframe`) and the visible v2 checkbox
  // (`api2/anchor?...size=normal`) must both still pause, or this fix
  // traded a false pause for a silent one.
  // ----------------------------------------------------------------------

  /**
   * Opens one of the vendor pages with EVERY third-party challenge host
   * aborted AT THE BROWSER. The probe reads the frame's `src` ATTRIBUTE
   * and never needs it to load, so aborting costs the test nothing -- and
   * asserting that the abort list is NON-EMPTY is the positive control:
   * without it, a route that silently failed to match would look exactly
   * like a test that passed, while the request went to the vendor.
   *
   * Both hosts in one matcher because the `size=invisible` rule has to be
   * measured on a non-Google host too (see
   * HCAPTCHA_INVISIBLE_ANCHOR_MARKUP) and a page that reaches hCaptcha for
   * real is the same mistake as one that reaches Google for real.
   */
  async function openChallengePage(path: string): Promise<{ page: Page; aborted: string[] }> {
    const page = await browser.newPage();
    const aborted: string[] = [];
    await page.route(
      /^https:\/\/(www\.google\.com|[a-z0-9.-]*\.?hcaptcha\.com)\//,
      async (route) => {
        aborted.push(route.request().url());
        await route.abort();
      },
    );
    await page.goto(`${server.origin}${path}`, { waitUntil: "load" });
    return { page, aborted };
  }

  it("still sees a /anchor frame that is NOT reCAPTCHA's, size=invisible and all", async () => {
    // FIX 1 OF THE RE-REVIEW, PINNED. The skip is reCAPTCHA's badge
    // anchor, on reCAPTCHA's own hosts; it is not "any /anchor path
    // anywhere that mentions size=invisible". Ahead of the host loop it
    // was the latter, and this 304x78 hCaptcha frame read `none`.
    const { page, aborted } = await openChallengePage("/hcaptcha-invisible-anchor");
    try {
      // The control: the frame really was requested and really was stopped
      // here, so nothing left the box and the markup is genuinely loaded.
      expect(aborted.length).toBeGreaterThan(0);
      expect(aborted[0]).toContain("hcaptcha.com");
      expect(aborted[0]).toContain("size=invisible");

      const decision = await readRenderedChallenge(page);
      expect(decision.kind).toBe("rendered");
      if (decision.kind !== "rendered") return;
      // Caught by the frame-host rule ALONE -- the markup carries no
      // `.h-captcha` class, so nothing else could have found it.
      expect(decision.challenges.map((challenge) => challenge.marker)).toEqual([
        "iframe hcaptcha.com",
      ]);
      expect(decision.challenges[0].width).toBeGreaterThanOrEqual(300);
      expect(decision.challenges[0].height).toBeGreaterThanOrEqual(70);
    } finally {
      await page.close();
    }
  }, 120_000);

  it("does NOT read the invisible-reCAPTCHA badge as a rendered challenge", async () => {
    const { page, aborted } = await openChallengePage("/invisible-badge");
    try {
      // The control first: the frame really was requested and really was
      // stopped here, so the rule below was measured without a third-party
      // call and the badge markup is genuinely in the page.
      expect(aborted.length).toBeGreaterThan(0);
      expect(aborted[0]).toContain("size=invisible");
      const badge = await page.locator(".grecaptcha-badge").boundingBox();
      expect(badge?.width).toBeGreaterThanOrEqual(250);
      expect(badge?.height).toBeGreaterThanOrEqual(50);

      // ...and it is still not a challenge. §6.3 hands an invisible check
      // to the destination policy, which is the next test.
      expect((await readRenderedChallenge(page)).kind).toBe("none");
    } finally {
      await page.close();
    }
  }, 120_000);

  it("lets a prep_only job SUCCEED on a badge page instead of pausing it", async () => {
    // THE BEHAVIOUR CHANGE, through the real `plan` with the REAL SHIPPED
    // POLICY -- no `destinationPolicy` override, because the point is what
    // production does on the only path production has. Before the badge
    // skip this returned `{ kind: "pause" }` and the worker wrote
    // `needs_human`.
    const deps = testDeps({ observations: [] });
    const { page } = await openChallengePage("/invisible-badge");
    try {
      const outcome = await createPlanStep({
        deps,
        submissionMode: "prep_only",
        fillCapability: "absent",
        userPresence: "absent",
      })(page, fakeJob({ jobUrl: page.url() }));

      expect(outcome.kind).toBe("prepared-only");
      if (outcome.kind !== "prepared-only") return;
      // And it is the user's own SETTING that is recorded as the reason,
      // not a captcha and not the site -- which is what the dashboard
      // shows them.
      expect(outcome.reason).toMatch(/prepare applications and let you submit them yourself/);

      // A prep_only pass types nothing, which is the other half of the
      // promise and is unaffected by any of this.
      const values = await page.evaluate(() =>
        Array.prototype.map.call(document.querySelectorAll("input"), (input) => input.value),
      );
      expect((values as string[]).every((value) => value === "")).toBe(true);
    } finally {
      await page.close();
    }
  }, 120_000);

  it("STILL pauses on the challenge overlay the same vendor draws (api2/bframe)", async () => {
    // The badge skip is scoped to the badge container and to anchor frames
    // declaring `size=invisible`. reCAPTCHA's solve overlay is a `bframe`
    // frame in its own top-level div, and it must still be seen -- this is
    // the assertion that stops the fix becoming a silent false negative.
    const { page } = await openChallengePage("/invisible-badge-challenged");
    try {
      const decision = await readRenderedChallenge(page);
      expect(decision.kind).toBe("rendered");
      if (decision.kind !== "rendered") return;
      expect(decision.challenges.map((challenge) => challenge.marker)).toContain(
        "iframe google.com",
      );
      // Exactly ONE thing on this page is a challenge: the overlay. The
      // badge sitting right next to it is not in the result.
      expect(decision.challenges).toHaveLength(1);
      expect(decision.challenges[0].height).toBeGreaterThanOrEqual(500);
    } finally {
      await page.close();
    }
  }, 120_000);

  it("STILL pauses on the visible reCAPTCHA checkbox, whose anchor says size=normal", async () => {
    // One query parameter apart from the badge, and on the other side of
    // §6.3's split: this is a widget a human is looking at.
    const { page } = await openChallengePage("/recaptcha-checkbox");
    try {
      const decision = await readRenderedChallenge(page);
      expect(decision.kind).toBe("rendered");
      if (decision.kind !== "rendered") return;
      const markers = decision.challenges.map((challenge) => challenge.marker);
      // Caught twice over -- by the container class and by the frame host
      // -- and the frame half is the one the badge skip could have broken.
      expect(markers).toContain(".g-recaptcha");
      expect(markers).toContain("iframe google.com");
    } finally {
      await page.close();
    }
  }, 120_000);
});

// ==========================================================================
// 4. The two §6 rows that must stop a submission, against the COMMITTED
//    fixtures, through the real `plan` and the real `fill`.
// ==========================================================================

describe("the rows that stop a submission before it starts (design §6.3, §6.7)", () => {
  let browser: Browser;
  let forms: Awaited<ReturnType<typeof startApplyBotFormFixtureServer>>;

  /**
   * A policy that says `automate`, so these tests exercise the rules
   * rather than stopping at the destination policy.
   *
   * TEST-ONLY, written under 98c9697's acceptance criterion in its own
   * words: "prove reachability with a test-only policy override rather than
   * by changing the shipped table". `fbf4c11` (2026-12-30) then changed the
   * shipped table deliberately -- it now answers `automate` for every
   * destination that is not `never` -- so this override no longer
   * LOOSENS anything; it just keeps these tests independent of the table,
   * which is still worth having.
   */
  const permissive = () => ({ policy: "automate" as const, reason: "test-only override" });

  beforeAll(async () => {
    browser = await chromium.launch({ headless: true });
    forms = await startApplyBotFormFixtureServer();
  }, 120_000);

  afterAll(async () => {
    await forms?.close();
    await browser?.close();
  });

  async function planFor(path: string) {
    const deps = testDeps({ observations: [] });
    const page = await browser.newPage();
    await page.goto(forms.urlFor(path), { waitUntil: "load" });
    const plan = createPlanStep({
      deps,
      submissionMode: "submit_on_behalf",
      fillCapability: "present",
      userPresence: "present",
      destinationPolicy: permissive,
    });
    const outcome = await plan(page, fakeJob({ jobUrl: page.url() }));
    return { page, outcome, deps };
  }

  it("pauses a form showing a visible challenge, with nothing typed into it", async () => {
    const { page, outcome } = await planFor(EDGE_CASE_FORMS.captchaVisible);
    try {
      // §6.3: "A visible, rendered challenge -> always pause. 'Prove you're
      // human' is in the never list, unconditionally."
      expect(outcome.kind).toBe("pause");
      if (outcome.kind !== "pause") return;
      expect(outcome.summary).toMatch(/prove you're human/i);
      // A STRUCTURAL notice (§6.8): there is no answer to a captcha that the
      // dashboard could accept, so it renders as a sentence with no input.
      expect(outcome.questions).toHaveLength(1);
      expect(outcome.questions[0].kind).toBe("structural");
      expect(outcome.questions[0].options).toEqual([]);
      // Nothing was typed: a pause from `plan` is pre-fill by construction,
      // and the page's own boxes are the proof.
      const values = await page.evaluate(() =>
        Array.prototype.map.call(document.querySelectorAll("input"), (input) => input.value),
      );
      expect((values as string[]).every((value) => value === "")).toBe(true);
    } finally {
      await page.close();
    }
  }, 120_000);

  it("sees the challenge widget's real rendered size in a real browser", async () => {
    // The fixture gives the widget an explicit 304x78, and the point of
    // reading it through Chromium is that the rule is measured against a
    // LAID-OUT page rather than against a parsed attribute.
    const page = await browser.newPage();
    try {
      await page.goto(forms.urlFor(EDGE_CASE_FORMS.captchaVisible), { waitUntil: "load" });
      const decision = await readRenderedChallenge(page);
      expect(decision.kind).toBe("rendered");
      if (decision.kind !== "rendered") return;
      expect(decision.challenges[0].width).toBeGreaterThanOrEqual(300);
      expect(decision.challenges[0].height).toBeGreaterThanOrEqual(70);
    } finally {
      await page.close();
    }
  }, 120_000);

  it("does NOT pause a form whose bot check is invisible -- that is the policy's call", async () => {
    // §6.3 splits the two deliberately: an invisible check present is
    // handed to the destination policy -- which answered `prepare_only` for
    // every destination until `fbf4c11` and now answers `automate`, with
    // the risk disclosed to the user instead -- NOT to the unconditional
    // pause. A rule that
    // paused on presence alone would make autonomous submission impossible
    // on every major ATS by accident rather than by decision.
    const page = await browser.newPage();
    try {
      await page.goto(forms.urlFor(EDGE_CASE_FORMS.captchaInvisible), { waitUntil: "load" });
      expect((await readRenderedChallenge(page)).kind).toBe("none");
    } finally {
      await page.close();
    }
  }, 120_000);

  it("pauses a form with a required legal attestation instead of submitting it", async () => {
    const { page, outcome, deps } = await planFor(EDGE_CASE_FORMS.requiredAttestation);
    try {
      // The plan itself is permitted -- the destination override says
      // `automate` -- so this is NOT the policy stopping it. It is §6.7's
      // first row: the attestation is an `ask`, and `fill` pauses on any
      // ask before typing anything.
      expect(outcome.kind).toBe("fill");
      if (outcome.kind !== "fill") return;
      const attestation = outcome.prepared.plan.entries.find((entry) =>
        entry.label.startsWith("I certify"),
      );
      expect(attestation?.action).toBe("ask");
      expect(attestation?.action === "ask" && attestation.reason).toBe("never_attestation");

      const filled = await createFillStep({ deps })(page, outcome.prepared.job, outcome.prepared);
      expect(filled.kind).toBe("pause");
      if (filled.kind !== "pause") return;
      expect(filled.questions.some((q) => q.questionText.startsWith("I certify"))).toBe(true);

      // TICKET 439cdbb, END TO END ON THE REAL FORM. The attestation
      // reaches the pause as `kind: "attestation"`, not `"field"` -- which
      // is what stops the dashboard rendering it as an answerable Yes/No
      // with Resume as its primary action, and each press re-planning,
      // re-refusing and spending another $0.22-$0.24.
      const certify = filled.questions.find((q) => q.questionText.startsWith("I certify"));
      expect(certify?.kind).toBe("attestation");

      // ...and the one-line summary above the notice does not ask her for an
      // answer it has just said there is nothing to give.
      expect(filled.summary).toContain("yours to finish");
      expect(filled.summary).not.toContain("answers before it can fill");
      expect(filled.summary).not.toContain("needs one answer");

      // NOTHING WAS TYPED, which is the §5.1 step 6 ordering: "If the plan
      // contains any `ask`, pause and do not fill."
      const values = await page.evaluate(() =>
        Array.prototype.map.call(document.querySelectorAll("input"), (input) =>
          input.type === "checkbox" ? String(input.checked) : input.value,
        ),
      );
      expect(values).toEqual(["", "false", "false"]);

      // And `submit` is unreachable from here: the worker returns on a
      // pause (src/applybot/worker.ts) and never commits the boundary.
      // Proved structurally in test/applybot-submit-worker.test.ts.
    } finally {
      await page.close();
    }
  }, 120_000);

  it("pauses an attestation form for a user who answered the background-check question yes", async () => {
    // §6.7's ORDERED carve-out, driven end to end: the same page carries an
    // "I consent to a background check" box, which IS fillable for a user
    // who answered `true`, next to an accuracy attestation that is never
    // fillable. A flat vocabulary match would either pause both (making
    // `backgroundCheckConsent` a setting ApplyBot can never use) or fill
    // both (agreeing to an accuracy attestation on the user's behalf).
    const page = await browser.newPage();
    try {
      await page.goto(forms.urlFor(EDGE_CASE_FORMS.requiredAttestation), { waitUntil: "load" });
      const adapter = (await readAtsContext(page)).resolution.adapter;
      const { inventory } = await readFieldInventory(page, adapter);
      const plan = buildFillPlan({
        inventory,
        preferences: { ...preferences(), backgroundCheckConsent: true },
        disclosures: null,
        postedSalaryRange: null,
        resume: null,
        maxAnnualSalaryUsd: 10_000_000,
        structuralClaims: claimStructuralAll(inventory.controls),
        semantic: await agreeingMapper().map({ inventory }),
        savedAnswers: [],
        employerName: null,
        priorAnswers: [],
      });
      const byLabel = (prefix: string) =>
        plan.entries.find((entry) => entry.label.startsWith(prefix));
      expect(byLabel("I certify")?.action).toBe("ask");
      expect(byLabel("I consent to a background check")?.action).toBe("fill");
    } finally {
      await page.close();
    }
  }, 120_000);
});
