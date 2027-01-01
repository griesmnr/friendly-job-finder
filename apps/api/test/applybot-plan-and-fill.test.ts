import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type {
  ApplicationPreferences,
  ApplyBotPlanRecord,
  VoluntaryDisclosures,
} from "@friendly-job-finder/shared";
import { type Browser, type Page, chromium } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DEFAULT_APPLICATION_PREFERENCES } from "../src/application-preferences/routes.js";
import { genericAdapter } from "../src/applybot/ats/adapters/generic.js";
import type { SubmitProbeResult } from "../src/applybot/ats/dom-probe.js";
import { destinationPolicy } from "../src/applybot/ats/policy.js";
import { readAtsContext } from "../src/applybot/ats/read.js";
import { readFieldInventory } from "../src/applybot/fields/inventory.js";
import { type FieldMapper, disabledFieldMapper } from "../src/applybot/fields/mapper.js";
import { buildFillPlan } from "../src/applybot/fields/plan.js";
import { claimStructuralAll } from "../src/applybot/fields/structural.js";
import type {
  PostedSalaryRange,
  PriorQuestionAnswer,
  SavedQuestionAnswer,
} from "../src/applybot/fields/types.js";
import { isBooleanControl, yesNoOptionFor } from "../src/applybot/fields/vocabulary.js";
import { type ClaimedApplyJob, isStructuralPauseQuestion } from "../src/applybot/jobs.js";
import { createFillStep } from "../src/applybot/submission/fill.js";
import {
  type SubmitStep,
  buildSubmissionDependencies,
  createApplyBotSubmissionFor,
} from "../src/applybot/submission/index.js";
import { createPlanStep, permissionFor } from "../src/applybot/submission/plan.js";
import {
  decideSubmitControl,
  locateSubmitControl,
} from "../src/applybot/submission/submit-control.js";
import {
  ControlNotOperableError,
  type PreparedApplication,
  ReadBackMismatchError,
  type ResumeChoice,
  type SubmissionDependencies,
} from "../src/applybot/submission/types.js";
import { CAPTURED_FORMS, startApplyBotFormFixtureServer } from "./helpers/applybot-form-fixture.js";
import {
  type FixtureRoute,
  type FixtureServer,
  startFixtureServer,
} from "./helpers/recording-http-server.js";

// --------------------------------------------------------------------------
// Ticket af70329 (ApplyBot epic 7dfa30b child #5, design
// docs/applybot-form-filling.md §5.0-§5.5, §6.5, §6.8, §8).
//
// Four properties, and each describe block below is one of them:
//
//   1. `prep_only` CANNOT FILL OR SUBMIT, structurally -- the capability
//      has no such property, which is asserted by looking for the property
//      and not by watching a call not happen (design §5.5).
//   2. `plan` PUTS NO USER DATA INTO THE PAGE -- proved by planning with a
//      preference set whose every value is a unique sentinel and then
//      reading the whole rendered document and every recorded request back.
//   3. The SUBMIT CONTROL is resolved once, uniquely, in `plan`, and a form
//      ApplyBot cannot submit pauses instead (design §5.1 step 5, §6.5).
//   4. `fill` writes through the handles, attaches the resume as an
//      in-memory Buffer, and READS BACK every value it wrote -- stopping
//      pre-submit on any mismatch (design §5.1 steps 6-9).
//
// Chromium is launched exactly as the other ApplyBot DOM tests launch it:
// plain `chromium.launch({ headless: true })`. The browser hardening is
// runBrowserJob's and is covered by test/applybot-sandbox.test.ts; these
// are DOM tests, not jobs. The worker-level, real-Postgres half of this
// ticket is test/applybot-plan-worker.test.ts.
// --------------------------------------------------------------------------

const API_DIR = new URL("..", import.meta.url).pathname;

/**
 * A form every control of which the plan can answer from stored
 * preferences, so `fill` has something to fill. Written here rather than
 * added to child #1's committed fixture list because it exists to exercise
 * THIS ticket's writing path, and a reader of these tests should be able to
 * see the markup the assertions are about.
 */
const FILLABLE_FORM = `<!doctype html><html lang="en">
<head><meta charset="utf-8"><title>Fillable single-page application</title></head>
<body><h1>Apply</h1>
<form id="application-form" method="POST" action="/apply">
  <div class="field"><label for="first_name">First Name *</label><input id="first_name" name="first_name" type="text" required></div>
  <div class="field"><label for="last_name">Last Name *</label><input id="last_name" name="last_name" type="text" required></div>
  <div class="field"><label for="email">Email *</label><input id="email" name="email" type="email" required></div>
  <div class="field"><label for="phone">Phone</label><input id="phone" name="phone" type="tel"></div>
  <div class="field"><label for="linkedin">LinkedIn Profile</label><input id="linkedin" name="linkedin" type="url"></div>
  <div class="field"><label for="resume">Resume *</label><input id="resume" name="resume" type="file" accept=".docx" required></div>
  <fieldset class="field"><legend>Are you authorized to work in the United States?</legend>
    <label><input type="radio" name="work_auth" value="Yes" required> Yes</label>
    <label><input type="radio" name="work_auth" value="No" required> No</label>
  </fieldset>
  <button type="submit">Submit application</button>
</form></body></html>`;

/**
 * Ticket 0c6494c, FIX 3 (review finding): every other fixture in this
 * file has `label === value` on its yes/no radios (`FILLABLE_FORM`'s own
 * "Yes"/"Yes" and "No"/"No", and the real `lever.html` capture is the
 * same), so nothing anywhere pins that `fill` keeps submitting the real
 * DOM VALUE once the plan also carries a human LABEL alongside it. A
 * mutation that swapped `setOneOption`/`setManyOptions` to type the
 * LABEL into the page instead of the VALUE survived the entire suite.
 *
 * This fixture is the one place `label !== value` on a control fill can
 * actually address -- unlike `ashby.html`'s own capture, both options
 * carry a REAL, present `value=` attribute (`auth_yes`/`auth_no`), so
 * this tests THIS ticket's fix in isolation from the separate, already
 * filed defect in `resolveControl` for a value-less control (measured
 * during this ticket, ticket 9e2933a).
 */
const LABEL_NOT_VALUE_FORM = FILLABLE_FORM.replace(
  '<label><input type="radio" name="work_auth" value="Yes" required> Yes</label>\n    <label><input type="radio" name="work_auth" value="No" required> No</label>',
  '<label><input type="radio" name="work_auth" value="auth_yes" required> Yes</label>\n    <label><input type="radio" name="work_auth" value="auth_no" required> No</label>',
);

/**
 * The same form, with one script: the FIRST NAME box silently truncates
 * whatever is typed into it. This is design §3.1's "typeahead comboboxes
 * that silently discarded the typed text", reduced to the smallest page
 * that exhibits it -- the production failure is a widget rewriting a value,
 * and what read-back has to do about it is identical.
 *
 * A PLAIN TEXT BOX, AND THAT IS THE WHOLE POINT. The first draft of this
 * fixture truncated the EMAIL box, and mutation testing then showed the
 * test passing with the entire read-back pass deleted: a truncated address
 * is `:invalid` to the browser, so step 9's validation sweep was catching
 * it and step 8 was never exercised. A truncated first name is perfectly
 * valid HTML, so nothing but read-back can notice it.
 */
const HOSTILE_FORM = FILLABLE_FORM.replace(
  "</form>",
  `</form><script>
  document.getElementById('first_name').addEventListener('input', function (event) {
    event.target.value = event.target.value.slice(0, 3);
  });
</script>`,
);

/** The same form again, with a phone pattern nothing ApplyBot stores can satisfy. */
const UNSATISFIABLE_FORM = FILLABLE_FORM.replace(
  '<input id="phone" name="phone" type="tel">',
  '<input id="phone" name="phone" type="tel" pattern="\\d{20}">',
);

/** Design §6.5: a step indicator AND a working submit button. */
const MULTI_PAGE_WITH_SUBMIT = FILLABLE_FORM.replace(
  "<h1>Apply</h1>",
  '<h1>Apply</h1><div role="progressbar" aria-label="Step 1 of 3">Step 1 of 3</div>',
);

/** Design §6.5: no submit at all, only a Next. */
const CONTINUE_ONLY_FORM = FILLABLE_FORM.replace(
  '<button type="submit">Submit application</button>',
  '<button type="button" id="next-step">Next</button>',
);

/**
 * The two shapes a `{ kind: "options" }` plan value can land on -- a
 * `<select multiple>` and a checkbox group -- which no captured vendor
 * fixture has. Both are claimed as `aiToolsUsed` by layer 3's vocabulary.
 *
 * ONE BOX SHIPS PRE-TICKED, and it is the one the stored answer does NOT
 * include. Mutation testing is why: with every box starting empty, a `fill`
 * that only ever TICKS passes exactly as well as one that sets the complete
 * state, and "ApplyBot never sends an answer the user did not give" was
 * being asserted by a fixture that could not tell the two apart.
 */
const MULTI_CHOICE_FORM = `<!doctype html><html lang="en">
<head><meta charset="utf-8"><title>Multi-choice application</title></head>
<body><form id="application-form" method="POST" action="/apply">
  <div class="field"><label for="first_name">First Name *</label><input id="first_name" name="first_name" type="text" required></div>
  <div class="field"><label for="ai">Which AI tools do you use? *</label>
    <select id="ai" name="ai" multiple required>
      <option value="Claude">Claude</option><option value="Copilot">Copilot</option><option value="Cursor">Cursor</option>
    </select></div>
  <fieldset class="field"><legend>Which AI assistants have you used? *</legend>
    <label><input type="checkbox" name="ai_boxes" value="Claude" required> Claude</label>
    <label><input type="checkbox" name="ai_boxes" value="Copilot" checked> Copilot</label>
    <label><input type="checkbox" name="ai_boxes" value="Cursor"> Cursor</label>
  </fieldset>
  <button type="submit">Submit application</button>
</form></body></html>`;

/**
 * The same form with the checkbox GROUP's `value=` attributes stripped --
 * Ashby's measured shape (0 of 28 radio/checkbox inputs carry one) applied
 * to a checkbox group, which no committed capture happens to ship: Ashby's
 * own "how did you hear about us" boxes each carry their own `name` and so
 * group as seven LONE checkboxes, not as one `multi_select`. Added by
 * ticket 9e2933a, which found the pre-existing `memberLocator` guard for
 * exactly this shape had nothing pinning it: removing it altogether
 * survived the whole suite.
 *
 * The `<select multiple>` above it keeps its real values, so the two
 * halves of `setManyOptions` can be told apart by which one stops.
 */
const VALUELESS_CHECKBOX_GROUP_FORM = MULTI_CHOICE_FORM.replace(
  '<label><input type="checkbox" name="ai_boxes" value="Claude" required> Claude</label>\n    <label><input type="checkbox" name="ai_boxes" value="Copilot" checked> Copilot</label>\n    <label><input type="checkbox" name="ai_boxes" value="Cursor"> Cursor</label>',
  '<label><input type="checkbox" name="ai_boxes" required> Claude</label>\n    <label><input type="checkbox" name="ai_boxes" checked> Copilot</label>\n    <label><input type="checkbox" name="ai_boxes"> Cursor</label>',
);

/**
 * TICKET 551ddf0: a form carrying ONE question no preference can answer, next
 * to two that every preference covers.
 *
 * The label is invented and matches no vocabulary in this repo, so layer 3
 * claims nothing and layer 4 (the agreeing mapper) has nothing to agree
 * with: the control is required and unclaimed, which is design §6.1's one
 * rule and the ordinary shape of every question Nicole was asked three times
 * on her real posting. Deliberately NOT a never-answer class -- an
 * attestation or an essay must keep refusing, which
 * test/applybot-fill-plan.test.ts pins separately.
 *
 * NO FILE CONTROL: this block is about the typed answer, and a resume
 * question would add a second reason to pause.
 */
const EMPLOYER_QUESTION_LABEL = "A question only this employer asks";
/**
 * Ticket 6aff263's fixture label, and it is a DIFFERENT question from
 * `EMPLOYER_QUESTION_LABEL` for a measured reason: that one contains the
 * words "this employer", which is an entry in
 * `COMPANY_SPECIFIC_ANSWER_PHRASES`, so a saved answer against it is
 * correctly refused and would make a useless fixture for the reuse path.
 * This one is Nicole's own reusable example from `d27018f`'s table.
 */
const SAVED_QUESTION_LABEL = "What was your major field of study?";
const EMPLOYER_QUESTION_FORM = `<!doctype html><html lang="en">
<head><meta charset="utf-8"><title>Employer question</title></head>
<body><form id="application-form" method="POST" action="/apply">
  <div class="field"><label for="first_name">First Name *</label><input id="first_name" name="first_name" type="text" required></div>
  <div class="field"><label for="q1">${EMPLOYER_QUESTION_LABEL} *</label><input id="q1" name="q1" type="text" required></div>
  <button type="submit">Submit application</button>
</form></body></html>`;

/**
 * Ticket `20576dc`: the committed edge-case fixture that carries the
 * location widget's BEHAVIOUR, served from disk rather than inlined here
 * so that exactly one copy of it exists (it is also reachable through
 * test/helpers/applybot-form-fixture.ts's own server).
 */
const LOCATION_AUTOCOMPLETE_FORM = readFileSync(
  path.join(
    path.dirname(fileURLToPath(import.meta.url)),
    "fixtures/applybot-forms/edge-cases/location-autocomplete.html",
  ),
  "utf8",
);

/**
 * Ticket `20576dc`: a form carrying TWO list-backed boxes. The adapter's
 * option selector is document-wide (that is how the vendor's own script
 * addresses it), so with two widgets the options of one would read as the
 * options of the other -- and the user would be choosing a city for the
 * wrong question. Inline rather than a committed fixture because nothing
 * here needs the widget's BEHAVIOUR: the refusal happens before anything
 * is typed, which is the property under test.
 */
const TWO_LOCATION_BOXES_FORM = `<!doctype html><html><head><title>Two</title>
<style>.dropdown-container{display:none}.hidden{display:none}</style></head><body>
<form id="application-form" method="POST">
<ul>
<li class="application-question"><label><div class="application-label">Full name *</div>
<div class="application-field"><input type="text" name="name" required></div></label></li>
<li class="application-question"><label><div class="application-label">Current location *</div>
<div class="application-field"><input class="location-input" id="location-input" type="text" name="location">
<div class="dropdown-container"><div class="dropdown-results"></div>
<div class="dropdown-no-results">No location found</div></div></div></label></li>
<li class="application-question"><label><div class="application-label">Preferred office *</div>
<div class="application-field"><input class="location-input" id="office-input" type="text" name="office">
</div></label></li>
</ul>
<button id="hcaptchaSubmitBtn" type="submit" class="hidden">Submit</button>
<button id="btn-submit" type="button" data-qa="btn-submit">Submit application</button>
</form></body></html>`;

/**
 * Ticket `20576dc`, F1 of the `fable` review: the behavioural location
 * fixture with a VISIBLE hCaptcha added to it.
 *
 * Built by injection rather than as a fourth committed fixture so that the
 * widget's behaviour has exactly one definition -- a hand-copied second
 * copy is the thing most likely to drift out of agreement with the first,
 * and this page's whole job is to prove that the widget is NOT typed into.
 */
const LOCATION_WITH_VISIBLE_CAPTCHA_FORM = LOCATION_AUTOCOMPLETE_FORM.replace(
  "</form>",
  `<div class="h-captcha" data-sitekey="not-a-real-sitekey" style="width:304px;height:78px;display:block">
     <div role="presentation" aria-label="I'm not a robot verification widget"
          style="width:300px;height:74px;border:1px solid #ccc"></div>
   </div></form>`,
);

/**
 * Ticket `20576dc`, F2 of the `fable` review: a list-backed box that opens
 * its flyout and then NEVER ANSWERS -- no options, and no "no results"
 * marker either (the element is absent entirely). That is the shape of a
 * geocoder slower than the deadline, and it is the one case that must not
 * be reported as "there is no such place".
 */
const SILENT_LOCATION_WIDGET_FORM = `<!doctype html><html><head><title>Silent</title>
<style>.dropdown-container{display:none}.hidden{display:none}</style></head><body>
<form id="application-form" method="POST">
<ul>
<li class="application-question"><label><div class="application-label">Full name *</div>
<div class="application-field"><input type="text" name="name" required></div></label></li>
<li class="application-question"><label><div class="application-label">Current location *</div>
<div class="application-field"><input class="location-input" id="location-input" type="text" name="location">
<div class="dropdown-container"><div class="dropdown-results"></div></div></div></label></li>
<li class="application-question"><label><div class="application-label">Phone</div>
<div class="application-field"><input type="text" name="phone"></div></label></li>
</ul>
<button id="hcaptchaSubmitBtn" type="submit" class="hidden">Submit</button>
<button id="btn-submit" type="button" data-qa="btn-submit">Submit application</button>
</form>
<script>
var silentInput = document.querySelector("input.location-input");
silentInput.addEventListener("input", function () {
  document.querySelector(".dropdown-container").style.display = "flex";
});
// The vendor's clear-on-blur, kept so this page differs from the
// behavioural fixture in ONE respect only -- that its list never arrives.
// Without it the leftover-query assertion below would be measuring this
// fixture's omission rather than the code's cleanup.
silentInput.addEventListener("blur", function () {
  if (document.querySelector(".dropdown-container").style.display !== "none") {
    document.querySelector(".dropdown-container").style.display = "none";
    silentInput.value = "";
  }
});
</script></body></html>`;

/**
 * Ticket 6aff263: one reusable question and one preference-backed box, so a
 * saved answer can be seen reaching the employer's own control while
 * everything around it behaves as it did.
 */
const SAVED_ANSWER_FORM = `<!doctype html><html lang="en">
<head><meta charset="utf-8"><title>Saved answer</title></head>
<body><form id="application-form" method="POST" action="/apply">
  <div class="field"><label for="first_name">First Name *</label><input id="first_name" name="first_name" type="text" required></div>
  <div class="field"><label for="q1">${SAVED_QUESTION_LABEL} *</label><input id="q1" name="q1" type="text" required></div>
  <button type="submit">Submit application</button>
</form></body></html>`;

const PAGES: Record<string, string> = {
  "/fillable": FILLABLE_FORM,
  "/location-autocomplete": LOCATION_AUTOCOMPLETE_FORM,
  "/two-location-boxes": TWO_LOCATION_BOXES_FORM,
  "/location-with-visible-captcha": LOCATION_WITH_VISIBLE_CAPTCHA_FORM,
  "/silent-location-widget": SILENT_LOCATION_WIDGET_FORM,
  "/valueless-checkbox-group": VALUELESS_CHECKBOX_GROUP_FORM,
  "/multi-choice": MULTI_CHOICE_FORM,
  "/hostile": HOSTILE_FORM,
  "/unsatisfiable": UNSATISFIABLE_FORM,
  "/multi-page-with-submit": MULTI_PAGE_WITH_SUBMIT,
  "/continue-only": CONTINUE_ONLY_FORM,
  "/label-not-value": LABEL_NOT_VALUE_FORM,
  "/employer-question": EMPLOYER_QUESTION_FORM,
  "/saved-answer": SAVED_ANSWER_FORM,
};

function routeFor(method: string, pathname: string): FixtureRoute {
  if (method === "GET") {
    const body = PAGES[pathname];
    if (body !== undefined) return { body };
    return { status: 404, contentType: "text/plain", body: "not found" };
  }
  return { body: "<!doctype html><title>Received</title>" };
}

// --------------------------------------------------------------------------
// The user whose data must never reach a page during `plan`.
//
// EVERY VALUE IS A UNIQUE SENTINEL, and that is what makes the assertion
// falsifiable: a search for "Nicole" could pass because the page never
// renders it for an unrelated reason, while a search for
// "ZZSENTINELFIRSTNAMEZZ" can only fail if the string was never put there.
// --------------------------------------------------------------------------
const SENTINELS = {
  firstName: "ZZSENTINELFIRSTZZ",
  lastName: "ZZSENTINELLASTZZ",
  email: "zzsentinelmailzz@example.invalid",
  phone: "555ZZSENTINELPHONEZZ",
  city: "ZZSENTINELCITYZZ",
  currentLocation: "ZZSENTINELLOCATIONZZ",
  linkedinUrl: "https://example.invalid/in/ZZSENTINELLINKEDINZZ",
  githubUrl: "https://example.invalid/ZZSENTINELGITHUBZZ",
  howDidYouHearAboutUs: "ZZSENTINELREFERRERZZ",
} as const;

const SENTINEL_RESUME_NAME = "ZZSENTINELRESUMEZZ.docx";
const SENTINEL_RESUME_BYTES = Buffer.from("ZZSENTINELRESUMEBYTESZZ");

function sentinelPreferences(): ApplicationPreferences {
  return {
    ...DEFAULT_APPLICATION_PREFERENCES,
    ...SENTINELS,
    authorizedToWorkInUs: true,
    requiresSponsorship: false,
    usCitizen: true,
    canStartImmediately: true,
    willingToRelocate: true,
    officeDaysOk: true,
    maxTravelPercent: 40,
    yearsOfExperience: 12,
    backgroundCheckConsent: true,
    resumeUploadConsent: true,
  };
}

function everySentinel(): string[] {
  return [...Object.values(SENTINELS), SENTINEL_RESUME_NAME, SENTINEL_RESUME_BYTES.toString()];
}

const DOCX = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";

function fakeJob(overrides: Partial<ClaimedApplyJob> = {}): ClaimedApplyJob {
  return {
    id: "00000000-0000-4000-8000-000000000001",
    userId: "00000000-0000-4000-8000-000000000002",
    applicationId: "00000000-0000-4000-8000-000000000003",
    leaseId: "00000000-0000-4000-8000-000000000004",
    attempt: 1,
    jobUrl: null,
    // `a492791`: a fake job stands in for one a user pressed for, which is
    // what every test in this file is about. An override can say
    // `"operator"` to exercise the refusal instead.
    origin: "user",
    ...overrides,
  };
}

/**
 * A layer-4 reading that AGREES with layer 3 on everything it claimed.
 *
 * Not a shortcut: design §3.1's agreement rule means nothing fills on one
 * reading, so a test of the WRITING path needs a second reader that agrees,
 * and the real one is an Anthropic call. The mapper is injected for exactly
 * this reason (fields/mapper.ts), and test/applybot-fill-plan.test.ts owns
 * the rules about what agreement means.
 */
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

interface DepsOverrides {
  preferences?: ApplicationPreferences;
  resumeChoice?: ResumeChoice;
  resumeBytes?: Buffer | null;
  mapper?: FieldMapper;
  recorded?: ApplyBotPlanRecord[];
  /** Design §4.4's input. See the posting-range block at the end of this file. */
  postedSalaryRange?: PostedSalaryRange | null;
  /**
   * Ticket 551ddf0: answers the user typed into an earlier pause on this
   * job. Defaults to `[]` -- the first plan of a job that has been asked
   * nothing, which is what every test here but the 551ddf0 block describes.
   */
  priorAnswers?: PriorQuestionAnswer[];
  salaryRangeAskedFor?: string[];
  /**
   * Ticket 6aff263: answers the user asked to keep for FUTURE applications,
   * the employer whose form this is, and what `fill` recorded as having
   * been USED. All default to nothing, which is a user who has never ticked
   * the box -- what every test here but the 6aff263 block describes.
   */
  savedAnswers?: SavedQuestionAnswer[];
  employerName?: string | null;
  employerNameAskedFor?: string[];
  savedAnswerUses?: {
    context: { userId: string; applicationId: string };
    questionTexts: string[];
  }[];
}

function testDeps(overrides: DepsOverrides = {}): SubmissionDependencies {
  const recorded = overrides.recorded ?? [];
  return {
    fieldMapper: overrides.mapper ?? agreeingMapper(),
    maxAnnualSalaryUsd: 10_000_000,
    async loadAnswers() {
      return {
        preferences: overrides.preferences ?? sentinelPreferences(),
        disclosures: null,
      };
    },
    async chooseResume() {
      return (
        overrides.resumeChoice ?? {
          kind: "chosen",
          resume: {
            resumeId: "00000000-0000-4000-8000-00000000000a",
            fileName: SENTINEL_RESUME_NAME,
            contentType: DOCX,
          },
        }
      );
    },
    async loadPriorAnswers() {
      return overrides.priorAnswers ?? [];
    },
    // Ticket 6aff263: the cross-application trio. Empty/`null` by default,
    // so a test that does not mention saved answers describes a user who
    // has never ticked the box -- and `savedAnswerUses` collects what
    // `fill` records, so a test can assert on it without a database.
    async loadSavedAnswers() {
      return overrides.savedAnswers ?? [];
    },
    async employerName(applicationId) {
      overrides.employerNameAskedFor?.push(applicationId);
      return overrides.employerName ?? null;
    },
    async recordSavedAnswerUses(context, questionTexts) {
      overrides.savedAnswerUses?.push({ context, questionTexts: [...questionTexts] });
    },
    async loadResumeFile() {
      const bytes =
        overrides.resumeBytes === undefined ? SENTINEL_RESUME_BYTES : overrides.resumeBytes;
      if (bytes === null) return null;
      return { fileName: SENTINEL_RESUME_NAME, contentType: DOCX, bytes };
    },
    async postedSalaryRange(applicationId) {
      overrides.salaryRangeAskedFor?.push(applicationId);
      return overrides.postedSalaryRange ?? null;
    },
    async recordPlan(_job, record) {
      recorded.push(record);
    },
    async recordSubmitObservation() {
      // Child #8's §5.4 record. Nothing in THIS file reaches `submit`, so a
      // call here would itself be a finding.
      throw new Error("recordSubmitObservation is not reachable from plan or fill");
    },
    // Design §6.3's user-presence gate (ticket 98c9697). "present" so that
    // this file keeps testing what it was written to test -- the fill
    // decision's OTHER inputs -- rather than every case collapsing into
    // "nobody is watching". test/applybot-submit.test.ts owns the absent case.
    async userPresence() {
      return "present";
    },
  };
}

/**
 * Assembles a `PreparedApplication` from the REAL production pieces --
 * `readFieldInventory`, `buildFillPlan`, `locateSubmitControl` -- rather
 * than through `createPlanStep`.
 *
 * WHY NOT THROUGH `plan`: `plan` refuses to permit filling unless the
 * destination policy says `automate` AND the user is present. This helper
 * predates `fbf4c11` (2026-12-30), when the first of those was the hard
 * one -- `AUTOMATE_ALLOWLIST` was empty and no destination in this repo
 * would ever be handed a prepared application. That table is retired and
 * the policy now permits; and since `ca53c77` (2026-12-31) `userPresence`
 * is not the hard one either -- production ships `"present"`, so what
 * `plan` would decline on for a `submit_on_behalf` user is nothing at all.
 * This helper therefore no longer exists to route around a gate; it exists
 * so `fill` can be exercised against a real page without building a whole
 * plan first. The permission decision is unit-tested on its own below
 * (`permissionFor`), and the worker's structural gate is tested in
 * test/applybot-plan-worker.test.ts; this helper exists so that `fill`'s
 * own behaviour can be tested against a real page without depending on
 * either.
 */
async function prepare(
  page: Page,
  options: {
    preferences?: ApplicationPreferences;
    resumeFileName?: string;
    /** Added by 9e2933a: the voluntary-disclosure answers a plan is built from. */
    disclosures?: VoluntaryDisclosures;
    /** Ticket 551ddf0: answers the user typed into an earlier pause on this job. */
    priorAnswers?: readonly PriorQuestionAnswer[];
    /** Ticket 6aff263: answers the user saved for FUTURE applications. */
    savedAnswers?: readonly SavedQuestionAnswer[];
    /** Ticket 6aff263: the company whose form this is. */
    employerName?: string | null;
  } = {},
): Promise<PreparedApplication> {
  const context = await readAtsContext(page);
  const adapter = context.resolution.adapter;
  const { inventory, handles } = await readFieldInventory(page, adapter);
  const claims = claimStructuralAll(inventory.controls);
  const plan = buildFillPlan({
    inventory,
    preferences: options.preferences ?? sentinelPreferences(),
    disclosures: options.disclosures ?? null,
    postedSalaryRange: null,
    resume: { fileName: options.resumeFileName ?? SENTINEL_RESUME_NAME, contentType: DOCX },
    maxAnnualSalaryUsd: 10_000_000,
    structuralClaims: claims,
    semantic: await agreeingMapper().map({ inventory }),
    priorAnswers: options.priorAnswers ?? [],
    savedAnswers: options.savedAnswers ?? [],
    employerName: options.employerName ?? null,
  });
  const submit = await locateSubmitControl(page, adapter);
  if (submit.kind !== "resolved") {
    throw new Error(`fixture's submit control did not resolve: ${JSON.stringify(submit)}`);
  }
  const job = fakeJob({ jobUrl: page.url() });
  const resume = {
    resumeId: "00000000-0000-4000-8000-00000000000a",
    fileName: options.resumeFileName ?? SENTINEL_RESUME_NAME,
    contentType: DOCX,
  };
  return {
    job,
    applyFormUrl: page.url(),
    vendor: context.resolution.vendor,
    adapter,
    inventory,
    handles,
    plan,
    resume,
    submitControl: submit.control,
    record: {
      version: 1,
      applyFormUrl: page.url(),
      vendor: context.resolution.vendor,
      destination: { policy: context.policy.policy, reason: context.policy.reason },
      fillPermission: { permitted: true },
      resume,
      submitControlLabel: submit.control.label,
      plan,
    },
  };
}

// ==========================================================================
// 1. Design §5.5: the capability is ABSENT, not declined.
// ==========================================================================

describe("prep_only's incapacity is structural (design §5.5)", () => {
  const submit: SubmitStep = async () => {
    throw new Error("child #8 owns submit; nothing in this ticket may call it");
  };

  function factory(mode: "prep_only" | "submit_on_behalf", withSubmit: boolean) {
    return createApplyBotSubmissionFor({
      deps: testDeps(),
      loadSubmissionMode: async () => mode,
      submit: withSubmit ? submit : undefined,
    });
  }

  it("hands a prep_only job an object with ONE property, and that property is `plan`", async () => {
    const capability = await factory("prep_only", true)(fakeJob());

    // ABSENCE, VERIFIED. Not "fill was not called" -- there is nothing
    // named `fill` on this object to call, so no bug in fill.ts can run
    // for this user however the worker is rewritten.
    expect(Object.keys(capability)).toEqual(["plan"]);
    expect("fill" in capability).toBe(false);
    expect("submit" in capability).toBe(false);
    // Not inherited from a prototype either: a `fill` reachable through the
    // chain would satisfy `in` and would be just as callable.
    const asRecord = capability as unknown as Record<string, unknown>;
    expect(asRecord.fill).toBeUndefined();
    expect(asRecord.submit).toBeUndefined();
    expect(typeof asRecord.plan).toBe("function");
  });

  it("hands a submit_on_behalf job all three, when a submit step exists", async () => {
    const capability = await factory("submit_on_behalf", true)(fakeJob());
    expect(Object.keys(capability).sort()).toEqual(["fill", "plan", "submit"]);
  });

  it("hands a submit_on_behalf job `plan` alone while child #8's submit does not exist", async () => {
    // What production runs today. Filling a form nothing can submit is the
    // exposure design §5.0 exists to prevent, so the absence of `submit`
    // takes `fill` with it rather than leaving a half-capability.
    const capability = await factory("submit_on_behalf", false)(fakeJob());
    expect(Object.keys(capability)).toEqual(["plan"]);
  });

  it("reads the mode per JOB, because submission_mode is per user", async () => {
    const seen: string[] = [];
    const submissionFor = createApplyBotSubmissionFor({
      deps: testDeps(),
      loadSubmissionMode: async (userId) => {
        seen.push(userId);
        return userId.endsWith("f") ? "submit_on_behalf" : "prep_only";
      },
      submit,
    });
    const cautious = await submissionFor(fakeJob({ userId: "user-a" }));
    const bold = await submissionFor(fakeJob({ userId: "user-f" }));
    expect(Object.keys(cautious)).toEqual(["plan"]);
    expect(Object.keys(bold).sort()).toEqual(["fill", "plan", "submit"]);
    expect(seen).toEqual(["user-a", "user-f"]);
  });
});

// ==========================================================================
// BOTH SIDES OF THE TOGGLE, AGAINST THE SHIPPED TABLE (ticket `fbf4c11`).
//
// Nicole: "I am going to test both ways, like submit for me and then also
// the other way. We're going to have to test both ways." So the thing
// under test here is not a hypothetical guard -- it is the control she is
// about to flip between runs, read against the REAL `destinationPolicy`
// rather than this file's overrides, because the override is exactly what
// would hide a wrong table.
// ==========================================================================

describe("the shipped table after fbf4c11, decided by `permissionFor` for each mode", () => {
  // A real Lever posting host -- the vendor her worker actually navigated.
  const shipped = destinationPolicy("https://jobs.lever.co/exampleco/abc", "lever");

  it("the table itself permits, which is the whole of what this ticket changed", () => {
    expect(shipped.policy).toBe("automate");
  });

  it("submit_on_behalf: permitted, once the mode, the capability, the table and presence all agree", () => {
    expect(
      permissionFor(
        { submissionMode: "submit_on_behalf", fillCapability: "present", userPresence: "present" },
        shipped,
        true,
      ),
    ).toEqual({ permitted: true });
  });

  it("prep_only: STILL refused, by the user's own setting, with everything else permissive", () => {
    // Her decision is "respect what the user selected", not "always
    // submit". Every other input here is the permissive one -- the shipped
    // table says automate, the user is present, the submit control
    // resolved -- so the ONLY thing refusing is the mode, and the reason
    // the dashboard shows names the setting rather than the site.
    const permission = permissionFor(
      { submissionMode: "prep_only", fillCapability: "absent", userPresence: "present" },
      shipped,
      true,
    );
    expect(permission).toMatchObject({ permitted: false, source: "submission_mode" });
    expect(permission.permitted === false && permission.reason).toContain(
      "prepare applications and let you submit them yourself",
    );
    // And it is refused even if a `fill` were somehow handed to it: the
    // mode is checked FIRST, so a capability built wrong still cannot fill
    // for a prep_only user.
    expect(
      permissionFor(
        { submissionMode: "prep_only", fillCapability: "present", userPresence: "present" },
        shipped,
        true,
      ),
    ).toMatchObject({ permitted: false, source: "submission_mode" });
  });

  it("submit_on_behalf with presence withheld: refused by presence, not by the table", () => {
    // WHAT THIS TEST MEANS CHANGED ON 2026-12-31 (`ca53c77`) AND IT IS
    // WORTH SAYING WHICH. It used to describe production -- "what a run
    // against a real posting records right now", the answer to "did
    // `fbf4c11` switch submission on?" (it did not). Production no longer
    // supplies `"absent"` to anything, so this is now a pin on the
    // DECISION FUNCTION: presence refuses on its own, with the mode, the
    // capability, the shipped table and the submit control all permissive.
    //
    // It is not dead weight. It is the branch a future presence rule turns
    // back on -- `8452607`'s open question is presence at the moment of
    // SUBMIT, minutes after the user walked away -- and if that rule ever
    // lands, this is the assertion that says what it does.
    const permission = permissionFor(
      { submissionMode: "submit_on_behalf", fillCapability: "present", userPresence: "absent" },
      shipped,
      true,
    );
    expect(permission).toMatchObject({ permitted: false, source: "user_not_present" });

    // AND THE SENTENCE IT CARRIES IS PINNED, because this one is shown to
    // the user verbatim and said something `ca53c77` made false: "ApplyBot
    // only types into an application while you're there to see it happen."
    // It does type without anyone watching now, by Nicole's own decision,
    // so a reason that claims otherwise is the copy defect `fbf4c11` exists
    // to stop -- and a false sentence waiting inside an unreachable branch
    // is harder to notice than one on screen. A permission reason may
    // describe THIS RUN and must not describe the product.
    const reason = permission.permitted === false ? permission.reason : "";
    expect(reason).toMatch(/could not confirm you asked for this particular run/i);
    expect(reason).not.toMatch(/only types/i);
    expect(reason).not.toMatch(/while you'?re there/i);
  });

  it("the shipped Lever row, production's own presence value, and a resolved control: PERMITTED", async () => {
    // THE SENTENCE THIS WHOLE TICKET IS, ASSERTED RATHER THAN DESCRIBED --
    // and deliberately NOT with a hand-written `"present"`. The presence
    // value comes from `buildSubmissionDependencies`, the policy from the
    // shipped `destinationPolicy` on a real Lever host (the vendor whose
    // postings Nicole actually has), and the mode is the one she has
    // stored. Every input is the shipped one, so this test says: a
    // `submit_on_behalf` user on a Lever posting with a resolvable submit
    // control IS PERMITTED TO FILL AND SUBMIT.
    //
    // Hand-writing `"present"` here would have made it a test of a literal
    // this file typed. Reading it from production is what makes flipping
    // the constant back to `"absent"` fail this test.
    const production = buildSubmissionDependencies({ fieldMapper: disabledFieldMapper });
    const shippedPresence = await production.userPresence(
      fakeJob({ jobUrl: "https://jobs.lever.co/exampleco/abc" }),
    );
    expect(
      permissionFor(
        {
          submissionMode: "submit_on_behalf",
          fillCapability: "present",
          userPresence: shippedPresence,
        },
        shipped,
        true,
      ),
    ).toEqual({ permitted: true });
  });

  it("USAJOBS is refused by the table whatever the mode, and that was never in question", () => {
    const usajobs = destinationPolicy("https://www.usajobs.gov/job/1", null);
    expect(usajobs.policy).toBe("never");
    // `never` does not even reach `permissionFor` -- `plan` throws
    // DestinationNotAutomatableError on it (tested in this file's plan
    // section) -- but if it ever did, the permission must still refuse.
    expect(
      permissionFor(
        { submissionMode: "submit_on_behalf", fillCapability: "present", userPresence: "present" },
        usajobs,
        true,
      ),
    ).toMatchObject({ permitted: false, source: "destination_policy" });
  });
});

describe("which prepare_only applied (design §6.3's record)", () => {
  // `prepareOnly` is no longer a value the SHIPPED table ever returns
  // (`fbf4c11`, 2026-12-30), but `permissionFor` must still refuse on a
  // non-`automate` policy: `never` reaches it from the shipped table, and
  // `applybot_jobs.plan` rows written before that date carry
  // `prepare_only`. So these stay, and they are now a pin on the DECISION
  // FUNCTION rather than a restatement of the table.
  const automate = { policy: "automate", reason: "nothing about this destination refuses" };
  const prepareOnly = { policy: "prepare_only", reason: "invisible bot check" };

  it("names the user's own setting first, even when the policy would also refuse", () => {
    const permission = permissionFor(
      { submissionMode: "prep_only", fillCapability: "absent", userPresence: "present" },
      prepareOnly,
      true,
    );
    expect(permission).toMatchObject({ permitted: false, source: "submission_mode" });
    expect(permission.permitted === false && permission.reason).toMatch(/your applybot setting/i);
  });

  it("names the destination policy when the user asked for submission", () => {
    const permission = permissionFor(
      { submissionMode: "submit_on_behalf", fillCapability: "present", userPresence: "present" },
      prepareOnly,
      true,
    );
    expect(permission).toEqual({
      permitted: false,
      source: "destination_policy",
      reason: "invisible bot check",
    });
  });

  /**
   * ONE FLIP PER ROW, FROM A FULLY PERMISSIVE BASELINE -- the shape
   * `ca53c77` asked for, and the reason for the shape: with every gate but
   * one permitting, each row proves that ONE input refuses ON ITS OWN. A
   * test that withholds two things at once cannot tell which one did the
   * refusing, so it stays green when a change opens one of them, and this
   * is the function where opening one gate by accident ends with an
   * application sent to a real employer.
   *
   * The `source` is asserted too, not just `permitted: false`. It is the
   * sentence the dashboard shows the user and the value written into
   * `applybot_job_plans`, so a refusal attributed to the wrong gate is a
   * defect even though the fill was correctly withheld.
   */
  it("permits filling only when the mode, the capability, the policy, presence and the submit control all allow it", () => {
    type Inputs = {
      capability: Parameters<typeof permissionFor>[0];
      policy: Parameters<typeof permissionFor>[1];
      submitControlResolved: boolean;
    };
    const permissive: Inputs = {
      capability: {
        submissionMode: "submit_on_behalf",
        fillCapability: "present",
        userPresence: "present",
      },
      policy: automate,
      submitControlResolved: true,
    };
    // The baseline itself: everything permits, so filling is permitted.
    // Without this row every refusal below could be satisfied by a
    // `permissionFor` that simply never permits anything.
    expect(
      permissionFor(permissive.capability, permissive.policy, permissive.submitControlResolved),
    ).toEqual({ permitted: true });

    const refusals: {
      what: string;
      input: Inputs;
      source: "submission_mode" | "destination_policy" | "user_not_present";
    }[] = [
      {
        what: "the user's own mode",
        input: {
          ...permissive,
          capability: { ...permissive.capability, submissionMode: "prep_only" },
        },
        source: "submission_mode",
      },
      {
        what: "a capability built with no fill on it",
        input: {
          ...permissive,
          capability: { ...permissive.capability, fillCapability: "absent" },
        },
        source: "submission_mode",
      },
      {
        what: "the destination policy",
        input: { ...permissive, policy: prepareOnly },
        source: "destination_policy",
      },
      {
        what: "presence (Nicole's gate -- production supplies `present` since ca53c77)",
        input: {
          ...permissive,
          capability: { ...permissive.capability, userPresence: "absent" },
        },
        source: "user_not_present",
      },
      {
        what: "an unresolved submit control",
        input: { ...permissive, submitControlResolved: false },
        source: "destination_policy",
      },
    ];

    for (const refusal of refusals) {
      const permission = permissionFor(
        refusal.input.capability,
        refusal.input.policy,
        refusal.input.submitControlResolved,
      );
      expect(permission.permitted, refusal.what).toBe(false);
      expect(permission.permitted === false && permission.source, refusal.what).toBe(
        refusal.source,
      );
    }
  });
});

// ==========================================================================
// 2. Design §5.1 step 5 and §6.5: the submit control, decided purely.
// ==========================================================================

function probe(
  candidates: Partial<SubmitProbeResult["candidates"][number]>[],
  stepIndicatorText: string | null = null,
): SubmitProbeResult {
  return {
    rootMatched: true,
    stepIndicatorText,
    candidates: candidates.map((candidate, index) => ({
      selector: `html > body > form > button:nth-child(${index + 1})`,
      tag: "button",
      type: null,
      domId: null,
      domName: null,
      label: "",
      inFormRoot: true,
      disabled: false,
      styleHidden: false,
      ariaHidden: false,
      ...candidate,
    })),
  };
}

describe("resolving the submit control uniquely (design §5.1 step 5, §6.5)", () => {
  it("resolves the one control whose label says it submits", () => {
    const decision = decideSubmitControl(
      probe([{ label: "Attach" }, { label: "Submit application", type: "submit", domId: "sub" }]),
    );
    expect(decision.kind).toBe("resolved");
    expect(decision.kind === "resolved" && decision.control.domId).toBe("sub");
    // Normalised, because that is what the pre-click identity check compares.
    expect(decision.kind === "resolved" && decision.control.label).toBe("submit application");
  });

  it('does NOT treat a bare "Apply" button as the submit (the measured Greenhouse decoy)', () => {
    // Greenhouse's captured form ships `aria-label="Apply"` on the button
    // that REVEALS the form. If that counted, every Greenhouse application
    // would be ambiguous and would pause.
    const decision = decideSubmitControl(
      probe([{ label: "Apply" }, { label: "Submit application", type: "submit", domId: "sub" }]),
    );
    expect(decision.kind === "resolved" && decision.control.domId).toBe("sub");
  });

  it("refuses when two controls both look like the submit", () => {
    const decision = decideSubmitControl(
      probe([{ label: "Submit application" }, { label: "Send application" }]),
    );
    expect(decision).toMatchObject({ kind: "refused", refusal: { kind: "ambiguous" } });
  });

  it("refuses a multi-page flow whose only forward control is a Next (§6.5)", () => {
    const decision = decideSubmitControl(probe([{ label: "Next", domId: "next-step" }]));
    expect(decision).toMatchObject({ kind: "refused", refusal: { kind: "multi_page" } });
  });

  it("refuses a step indicator EVEN WHEN a submit control resolves", () => {
    // The fail-closed direction, and the one this file argues for: a page
    // showing "Step 1 of 3" is one page of several, and ApplyBot has no
    // evidence it filled the others. Clicking its submit would send an
    // application missing every page it never saw.
    const decision = decideSubmitControl(
      probe([{ label: "Submit application", type: "submit" }], "Step 1 of 3"),
    );
    expect(decision).toMatchObject({ kind: "refused", refusal: { kind: "multi_page" } });
    expect(decision.kind === "refused" && decision.refusal.detail).toContain("Step 1 of 3");
  });

  it("refuses a form with no button at all, and says so", () => {
    expect(decideSubmitControl(probe([]))).toMatchObject({
      kind: "refused",
      refusal: { kind: "not_found" },
    });
  });

  it("refuses a form whose only submit is disabled, rather than clicking something else", () => {
    const decision = decideSubmitControl(
      probe([{ label: "Submit application", disabled: true }, { label: "Attach" }]),
    );
    expect(decision).toMatchObject({ kind: "refused", refusal: { kind: "not_found" } });
  });

  it("ignores an aria-hidden candidate", () => {
    const decision = decideSubmitControl(
      probe([
        { label: "Submit application", ariaHidden: true },
        { label: "Submit application", domId: "real" },
      ]),
    );
    expect(decision.kind === "resolved" && decision.control.domId).toBe("real");
  });
});

// ==========================================================================
// 3. `plan` against real pages. The privacy property first.
// ==========================================================================

describe("plan, against a real page", () => {
  let browser: Browser;
  let server: FixtureServer;
  let page: Page;

  beforeAll(async () => {
    browser = await chromium.launch({ headless: true });
    server = await startFixtureServer(routeFor);
    page = await browser.newPage();
  }, 60_000);

  afterAll(async () => {
    await browser?.close();
    await server?.close();
  });

  /**
   * Everything the page is currently holding, as one string: its rendered
   * markup AND the live `value` PROPERTY of every control.
   *
   * Both halves are needed and the second is the one that matters. Typing
   * into an input changes its value property, not its `value` attribute, so
   * an `outerHTML`-only check would pass on a form that had been completely
   * filled in. Measured: `page.fill()` then `outerHTML` shows no trace.
   */
  async function everythingThePageHolds(): Promise<string> {
    return (await page.evaluate(
      "(() => { const parts = [document.documentElement.outerHTML]; for (const el of document.querySelectorAll('input, textarea, select')) { parts.push(String(el.value)); parts.push(el.checked ? 'checked' : 'unchecked'); } return parts.join('\\u0000'); })()",
    )) as string;
  }

  it("records a plan, refuses to fill, and says it was the user's own setting", async () => {
    await page.goto(`${server.origin}/fillable`);
    const recorded: ApplyBotPlanRecord[] = [];
    const plan = createPlanStep({
      deps: testDeps({ recorded }),
      submissionMode: "prep_only",
      fillCapability: "absent",
      userPresence: "present",
    });

    const outcome = await plan(page, fakeJob({ jobUrl: `${server.origin}/fillable` }));

    expect(outcome.kind).toBe("prepared-only");
    expect(recorded).toHaveLength(1);
    const record = recorded[0];
    expect(record.fillPermission).toMatchObject({ permitted: false, source: "submission_mode" });
    expect(record.applyFormUrl).toBe(`${server.origin}/fillable`);
    expect(record.submitControlLabel).toBe("submit application");
    expect(record.resume).toMatchObject({ fileName: SENTINEL_RESUME_NAME });
    // The deliverable itself: every control, with what it would have
    // answered. Seven controls, every one of them answerable.
    expect(record.plan.entries).toHaveLength(7);
    expect(record.plan.entries.every((entry) => entry.action === "fill")).toBe(true);
    expect(record.plan.questions).toEqual([]);
  });

  /**
   * Source with its comments removed, so a source-order assertion reads
   * CODE rather than the prose written about it. Deliberately crude --
   * it does not understand strings containing "//" -- which is safe for
   * the one module it is pointed at and would be a liability anywhere it
   * had to be believed about arbitrary input.
   */
  function withoutComments(source: string): string {
    return source.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/\/\/[^\n]*/g, " ");
  }

  it("touches the page for the LAST time before it reads any user data at all, EXCEPT the gated lookup", () => {
    /**
     * A STRUCTURAL VERSION OF THE TEST BELOW, and strictly stronger than
     * it. The sentinel scan proves no stored value is in the DOM or in a
     * request; it cannot see a shadow root or a cross-origin frame. This
     * one proves the user's data is not even IN SCOPE when `plan` last
     * touches the page: every page interaction -- the two ATS reads, the
     * one apply-link hop, the inventory read and the submit-control
     * search -- is written ABOVE `deps.loadAnswers`, which is the first
     * line in the whole module that holds anything of the user's.
     *
     * Found by this ticket's reviewer, which is why it is asserted rather
     * than merely true. Source order is a crude instrument, but it is the
     * right one here: it fails if a later edit moves the answers load up,
     * which is exactly the change that would quietly reopen the question.
     *
     * NARROWED BY TICKET `20576dc`, AND THE NARROWING IS THE DECISION.
     * This used to end with a blanket sweep -- nothing in the module may
     * reach for `page` after the answers are loaded. Nicole authorised
     * exactly one exception on 2027-01-01: a list-backed box (Lever's
     * "Current location") can only be asked what it offers by TYPING into
     * it, so its options are fetched after her stored value is in hand.
     * Deleting the assertion would have retired the property; what it
     * asserts now is the property that actually survived, which is that
     * the one exception is GATED -- between loading her data and the
     * `fillPermission` gate, the page is still not touched at all. A
     * `prep_only` job therefore still types nothing, which is the promise
     * her preferences page makes in those words.
     */
    const source = readFileSync(path.join(API_DIR, "src/applybot/submission/plan.ts"), "utf8");
    const loadsAnswers = source.indexOf("await deps.loadAnswers(job.userId)");
    // The anchor must be unique, or `indexOf` silently measures the wrong
    // one -- the recurring-string trap this file's own `lastIndexOf` on
    // `readAtsContext(page)` exists to avoid.
    expect(source.split("await deps.loadAnswers(job.userId)")).toHaveLength(2);
    expect(loadsAnswers).toBeGreaterThan(0);
    for (const interaction of [
      "await readAtsContext(page)",
      "await page.goto(",
      "await readFieldInventory(page, adapter)",
      "await locateSubmitControl(page, adapter)",
    ]) {
      // lastIndexOf, not indexOf: `readAtsContext` appears twice (once
      // before the hop loop and once inside it) and it is the LAST
      // occurrence that has to precede the load.
      expect(source.lastIndexOf(interaction), interaction).toBeLessThan(loadsAnswers);
    }

    // The gate itself must exist and be unique, for the same reason the
    // anchor above must be: a `indexOf` onto the wrong copy would measure
    // a window that proves nothing.
    // The anchor is the GATE'S OWN DECLARATION, not the `if` -- and it
    // moved here from `if (fillPermission.permitted) {` when the review's
    // F1 added the challenge conjunct. A declaration with `const` and `=`
    // in it cannot be written in prose by accident, which is the property
    // this anchor needs: the assertion below measures a WINDOW, and an
    // anchor that a comment could match would silently measure the wrong
    // one.
    const GATE = "const mayLookUp =";
    expect(source.split(GATE)).toHaveLength(2);
    const gate = source.indexOf(GATE);
    expect(gate).toBeGreaterThan(loadsAnswers);

    // THE WINDOW THAT MATTERS: her data is loaded, and the page is not
    // touched again until the permission has been decided. Same two
    // shapes as before -- member access AND call position -- because
    // "extract a helper" is the refactor that would otherwise slip a page
    // interaction in unseen.
    //
    // COMMENTS ARE STRIPPED FIRST, and that is a correctness fix rather
    // than tidiness: this window is full of prose ABOUT the page, and a
    // sentence ending "...the employer's page." matches `\bpage\.` exactly
    // as a real member access would. Before the strip, this assertion
    // could be failed by writing a comment and passed by deleting one,
    // which makes it an instrument that reports on its own documentation.
    expect(withoutComments(source.slice(loadsAnswers, gate))).not.toMatch(/[(,]\s*page\b|\bpage\./);

    // And the lookup is reached from nowhere else: one call site, inside
    // the gate. (The helper's own body touches the page, which is the
    // whole point of it, so the sweep above deliberately stops at the
    // gate rather than running to the end of the file.)
    expect(source.split("await fetchListBackedOptions(")).toHaveLength(2);
    expect(source.indexOf("await fetchListBackedOptions(")).toBeGreaterThan(gate);
  });

  it("PUTS NO USER DATA INTO THE PAGE -- not in the markup, not in a value, not in a request", async () => {
    await page.goto(`${server.origin}/fillable`);
    const before = server.requests.length;
    const recorded: ApplyBotPlanRecord[] = [];
    const plan = createPlanStep({
      deps: testDeps({ recorded }),
      submissionMode: "prep_only",
      fillCapability: "absent",
      userPresence: "present",
    });

    await plan(page, fakeJob({ jobUrl: `${server.origin}/fillable` }));

    // The plan it built DOES carry the user's data -- that is the point of
    // it -- so this is a test of where the data went, not of whether it
    // was read. Without this line the assertion below could pass simply
    // because nothing was ever loaded.
    expect(JSON.stringify(recorded[0].plan)).toContain(SENTINELS.firstName);

    const held = await everythingThePageHolds();
    for (const sentinel of everySentinel()) {
      expect(held, `page holds ${sentinel}`).not.toContain(sentinel);
    }
    // And nothing left the browser carrying one either: the fixture server
    // records every request it received, body and all.
    const sent = JSON.stringify(server.requests.slice(before));
    for (const sentinel of everySentinel()) {
      expect(sent, `a request carried ${sentinel}`).not.toContain(sentinel);
    }
    // The control is the other half of this assertion: the same scan, run
    // after a single real write, must FAIL -- otherwise it proves nothing.
    await page.locator("#first_name").fill(SENTINELS.firstName);
    expect(await everythingThePageHolds()).toContain(SENTINELS.firstName);
  });

  it("pauses on a multi-page flow even though its submit button resolves (§6.5), and records the plan anyway", async () => {
    await page.goto(`${server.origin}/multi-page-with-submit`);
    const recorded: ApplyBotPlanRecord[] = [];
    const plan = createPlanStep({
      deps: testDeps({ recorded }),
      submissionMode: "prep_only",
      fillCapability: "absent",
      userPresence: "present",
    });

    const outcome = await plan(
      page,
      fakeJob({ jobUrl: `${server.origin}/multi-page-with-submit` }),
    );

    expect(outcome.kind).toBe("pause");
    expect(outcome.kind === "pause" && outcome.summary).toMatch(/single-page/);
    expect(outcome.kind === "pause" && outcome.questions).toHaveLength(1);
    // §6.8: a pause records the plan alongside, so the user still sees
    // what ApplyBot did decide and not only what it got stuck on.
    expect(recorded).toHaveLength(1);
    expect(recorded[0].submitControlLabel).toBeNull();
    expect(recorded[0].plan.entries.length).toBeGreaterThan(0);
    // Ticket b1f1a40: this is a STRUCTURAL pause (the form's shape, not one
    // of its fields), and the dashboard needs to tell that apart from an
    // ordinary yes/no field question -- both use controlKind "choice" with
    // no options. The signal is a PRESENT, EMPTY options array rather than
    // an absent/null one; see STRUCTURAL_PAUSE_OPTIONS's comment in
    // jobs.ts.
    const question = outcome.kind === "pause" ? outcome.questions[0] : null;
    expect(question?.options).toEqual([]);
    expect(question && isStructuralPauseQuestion(question)).toBe(true);
  });

  it("pauses when the only forward control is a Next", async () => {
    await page.goto(`${server.origin}/continue-only`);
    const outcome = await createPlanStep({
      deps: testDeps(),
      submissionMode: "prep_only",
      fillCapability: "absent",
      userPresence: "present",
    })(page, fakeJob({ jobUrl: `${server.origin}/continue-only` }));
    expect(outcome.kind).toBe("pause");
    expect(outcome.kind === "pause" && outcome.summary).toMatch(/single-page/);
    // Same structural signal as the multi-page case above: a Next/Continue
    // dead end is also about the form's SHAPE, not a field.
    const question = outcome.kind === "pause" ? outcome.questions[0] : null;
    expect(question?.options).toEqual([]);
    expect(question && isStructuralPauseQuestion(question)).toBe(true);
  });

  it("asks which resume to send when the user has more than one and the form wants one (§8)", async () => {
    await page.goto(`${server.origin}/fillable`);
    const outcome = await createPlanStep({
      deps: testDeps({
        resumeChoice: {
          kind: "ask",
          question: {
            questionText: "Which resume should ApplyBot send with this application?",
            controlKind: "choice",
            options: [
              { value: "a", label: "Backend (match 82)" },
              { value: "b", label: "Frontend" },
            ],
            kind: "field",
          },
        },
      }),
      submissionMode: "prep_only",
      fillCapability: "absent",
      userPresence: "present",
    })(page, fakeJob({ jobUrl: `${server.origin}/fillable` }));

    expect(outcome.kind).toBe("pause");
    expect(outcome.kind === "pause" && outcome.questions[0].options).toHaveLength(2);
    // Ticket b1f1a40: a REAL field question (real option list) must never
    // be misread as structural, however empty-options-means-structural
    // sounds in isolation -- this one has options, so it is false however
    // many there are.
    const question = outcome.kind === "pause" ? outcome.questions[0] : null;
    expect(question && isStructuralPauseQuestion(question)).toBe(false);
  });

  it("does NOT ask which resume to send when the form has no resume control (§4.2's scoping)", async () => {
    // The walk is over the form's controls, never over the preference
    // model: an ambiguity about something this form never asks for must
    // not stop the job.
    const noResume = FILLABLE_FORM.replace(
      /<div class="field"><label for="resume">[\s\S]*?<\/div>/,
      "",
    );
    const local = await startFixtureServer((method) =>
      method === "GET" ? { body: noResume } : { body: "ok" },
    );
    try {
      await page.goto(`${local.origin}/no-resume`);
      const outcome = await createPlanStep({
        deps: testDeps({
          resumeChoice: {
            kind: "ask",
            question: { questionText: "Which resume?", controlKind: "choice", kind: "field" },
          },
        }),
        submissionMode: "prep_only",
        fillCapability: "absent",
        userPresence: "present",
      })(page, fakeJob({ jobUrl: `${local.origin}/no-resume` }));
      expect(outcome.kind).toBe("prepared-only");
    } finally {
      await local.close();
    }
  });

  it("fails loudly when the page has no apply form at all (§6.7: failed, not needs_human)", async () => {
    const local = await startFixtureServer(() => ({
      body: "<!doctype html><title>A posting</title><p>No form here.</p>",
    }));
    try {
      await page.goto(`${local.origin}/posting`);
      await expect(
        createPlanStep({
          deps: testDeps(),
          submissionMode: "prep_only",
          fillCapability: "absent",
          userPresence: "present",
        })(page, fakeJob({ jobUrl: `${local.origin}/posting` })),
      ).rejects.toThrow(/could not reach an application form/);
    } finally {
      await local.close();
    }
  });
});

// ==========================================================================
// 4. `fill`: the writing, the resume, and the read-back.
// ==========================================================================

describe("fill, against a real page", () => {
  let browser: Browser;
  let server: FixtureServer;
  let page: Page;

  beforeAll(async () => {
    browser = await chromium.launch({ headless: true });
    server = await startFixtureServer(routeFor);
    page = await browser.newPage();
  }, 60_000);

  afterAll(async () => {
    await browser?.close();
    await server?.close();
  });

  async function boxHolds(id: string): Promise<string> {
    return await page.locator(`#${id}`).inputValue();
  }

  it("writes every planned value through the handles and reads every one of them back", async () => {
    await page.goto(`${server.origin}/fillable`);
    const prepared = await prepare(page);
    const outcome = await createFillStep({ deps: testDeps() })(page, prepared.job, prepared);

    expect(outcome).toEqual({ kind: "hold" });
    expect(await boxHolds("first_name")).toBe(SENTINELS.firstName);
    expect(await boxHolds("last_name")).toBe(SENTINELS.lastName);
    expect(await boxHolds("email")).toBe(SENTINELS.email);
    expect(await boxHolds("phone")).toBe(SENTINELS.phone);
    expect(await boxHolds("linkedin")).toBe(SENTINELS.linkedinUrl);
    // The radio group's chosen MEMBER, reached by the option it carries.
    expect(await page.locator('input[name="work_auth"][value="Yes"]').isChecked()).toBe(true);
    expect(await page.locator('input[name="work_auth"][value="No"]').isChecked()).toBe(false);
  });

  it('ticket 0c6494c FIX 3: fill submits the DOM VALUE, not the label, when the two differ ("auth_yes"/"auth_no" vs "Yes"/"No")', async () => {
    await page.goto(`${server.origin}/label-not-value`);
    // The positive control: this fixture really did change the markup --
    // a silent no-op `.replace()` on `FILLABLE_FORM` would otherwise make
    // this whole test meaningless.
    expect(await page.locator('input[name="work_auth"][value="auth_yes"]').count()).toBe(1);
    expect(await page.locator('input[name="work_auth"][value="auth_no"]').count()).toBe(1);

    const prepared = await prepare(page);
    const authEntry = prepared.plan.entries.find((entry) =>
      entry.label.toLowerCase().includes("authorized to work"),
    );
    // Sanity: the plan itself carries the label/value split this test
    // exists to pin -- if this stops being true the test below would
    // pass for the wrong reason (nothing to tell apart).
    expect(authEntry).toMatchObject({
      action: "fill",
      value: { kind: "option", option: "auth_yes", optionLabel: "Yes" },
    });

    const outcome = await createFillStep({ deps: testDeps() })(page, prepared.job, prepared);
    expect(outcome).toEqual({ kind: "hold" });

    // THE PIN: the page received the submission VALUE. Before a mutation
    // that swaps `setOneOption`/`setManyOptions` to type the LABEL
    // instead, this reads "Yes" ticked under `value="auth_yes"`'s
    // sibling -- which does not exist, so BOTH radios read unchecked --
    // not "auth_yes" ticked. Checking both the chosen and the NOT-chosen
    // member is what makes a label/value swap visible either way.
    expect(await page.locator('input[name="work_auth"][value="auth_yes"]').isChecked()).toBe(true);
    expect(await page.locator('input[name="work_auth"][value="auth_no"]').isChecked()).toBe(false);
  });

  it("attaches the resume as an in-memory Buffer: the page receives the bytes, nothing touches the disk", async () => {
    await page.goto(`${server.origin}/fillable`);
    const prepared = await prepare(page);
    await createFillStep({ deps: testDeps() })(page, prepared.job, prepared);

    // What the BROWSER says it is holding: one file, with the stored name,
    // the stored content type, and exactly as many bytes as the Buffer had.
    const attached = (await page.evaluate(
      "(() => { const el = document.getElementById('resume'); return [el.files.length, el.files[0].name, el.files[0].type, el.files[0].size]; })()",
    )) as [number, string, string, number];
    expect(attached).toEqual([1, SENTINEL_RESUME_NAME, DOCX, SENTINEL_RESUME_BYTES.length]);
  });

  it("never writes the resume to disk, and the absence is the property", () => {
    // A SOURCE-LEVEL PIN, because "no file was written" is not observable
    // from the outside once the job has finished -- a temporary file
    // created and deleted leaves the same evidence as one never created.
    // What IS checkable is that this module cannot write one: it imports
    // no filesystem module and names no temporary directory. Design §8 and
    // f8c096b both state the property this way round.
    const source = readFileSync(path.join(API_DIR, "src/applybot/submission/fill.ts"), "utf8");
    expect(source).not.toMatch(/from "node:fs/);
    expect(source).not.toMatch(/from "node:os"/);
    expect(source).not.toMatch(/\b(writeFileSync|writeFile|createWriteStream|mkdtemp|tmpdir)\b/);
    // And it really does hand setInputFiles a buffer rather than a path:
    // the one-argument-object form is the in-memory one.
    expect(source).toMatch(
      /setInputFiles\(\s*\{ name: file\.fileName, mimeType: file\.contentType, buffer: file\.bytes \}/,
    );
  });

  it("stops pre-submit when a control did not keep what was typed into it (§5.1 step 8)", async () => {
    // The hostile page truncates the email box on every input event.
    await page.goto(`${server.origin}/hostile`);
    const prepared = await prepare(page);

    const error = await createFillStep({ deps: testDeps() })(page, prepared.job, prepared).catch(
      (err: unknown) => err,
    );

    expect(error).toBeInstanceOf(ReadBackMismatchError);
    const mismatch = error as ReadBackMismatchError;
    expect(mismatch.label).toBe("First Name *");
    // The READ-BACK's own sentence, not the validation sweep's: this
    // control is valid HTML and only a comparison against the plan can
    // see that it is wrong.
    expect(mismatch.message).toMatch(/holds 3 character/);
    // NO VALUES IN THE MESSAGE -- neither the one typed nor the one found.
    // `applybot_jobs.error` is a human sentence column, not a PII store.
    expect(mismatch.message).not.toContain(SENTINELS.firstName);
    expect(mismatch.message.toLowerCase()).not.toContain("zzsentinel");
    expect(mismatch.message).toContain("First Name *");
  });

  it("stops pre-submit when the form itself still rejects a filled value (§5.1 step 9)", async () => {
    // The phone box carries a pattern nothing ApplyBot stores can satisfy,
    // so the browser's own constraint validation refuses it. A failure here
    // is pre-submit and that is the whole reason the sweep runs before the
    // boundary rather than after it.
    await page.goto(`${server.origin}/unsatisfiable`);
    const prepared = await prepare(page);

    const error = await createFillStep({ deps: testDeps() })(page, prepared.job, prepared).catch(
      (err: unknown) => err,
    );

    expect(error).toBeInstanceOf(ReadBackMismatchError);
    expect((error as ReadBackMismatchError).label).toBe("Phone");
    expect((error as ReadBackMismatchError).message).toMatch(/still rejects/);
  });

  it("pauses on a plan with ANY ask, and types nothing at all (§5.1 step 6)", async () => {
    await page.goto(`${server.origin}/fillable`);
    // One preference withheld is enough: "First Name *" is required, so
    // design §6.1 turns it into an ask.
    const preferences: ApplicationPreferences = { ...sentinelPreferences(), firstName: null };
    const prepared = await prepare(page, { preferences });
    expect(prepared.plan.questions.length).toBeGreaterThan(0);

    const outcome = await createFillStep({ deps: testDeps({ preferences }) })(
      page,
      prepared.job,
      prepared,
    );

    expect(outcome.kind).toBe("pause");
    expect(outcome.kind === "pause" && outcome.questions[0].questionText).toBe("First Name *");
    // NOTHING WAS TYPED. Not "the asked control was skipped" -- the whole
    // form is untouched, including the five controls the plan could have
    // filled and the resume it had chosen.
    for (const id of ["first_name", "last_name", "email", "phone", "linkedin"]) {
      expect(await boxHolds(id), id).toBe("");
    }
    expect(await page.evaluate("document.getElementById('resume').files.length")).toBe(0);
    expect(await page.locator('input[name="work_auth"][value="Yes"]').isChecked()).toBe(false);
  });

  it("carries the question text exactly as the form reads it (§6.8)", async () => {
    await page.goto(`${server.origin}/fillable`);
    const preferences: ApplicationPreferences = {
      ...sentinelPreferences(),
      authorizedToWorkInUs: null,
    };
    const prepared = await prepare(page, { preferences });
    const outcome = await createFillStep({ deps: testDeps({ preferences }) })(
      page,
      prepared.job,
      prepared,
    );
    expect(outcome.kind === "pause" && outcome.questions).toContainEqual({
      questionText: "Are you authorized to work in the United States?",
      controlKind: "choice",
      options: [
        { value: "Yes", label: "Yes" },
        { value: "No", label: "No" },
      ],
      kind: "field",
    });
  });

  it("sets and reads back a multiple-select AND a checkbox group, including the boxes it must NOT tick", async () => {
    await page.goto(`${server.origin}/multi-choice`);
    const preferences: ApplicationPreferences = {
      ...sentinelPreferences(),
      aiToolsUsed: ["Claude", "Cursor"],
    };
    const prepared = await prepare(page, { preferences });
    expect(prepared.plan.questions).toEqual([]);

    const outcome = await createFillStep({ deps: testDeps({ preferences }) })(
      page,
      prepared.job,
      prepared,
    );

    expect(outcome).toEqual({ kind: "hold" });
    // The plan's option list is the COMPLETE answer for the control, so
    // the middle box is actively left unticked rather than merely not
    // ticked -- which is what makes a form that ships a box pre-ticked
    // (design §4.1's opt-in row) safe.
    expect(await page.locator('input[name="ai_boxes"][value="Claude"]').isChecked()).toBe(true);
    expect(await page.locator('input[name="ai_boxes"][value="Copilot"]').isChecked()).toBe(false);
    expect(await page.locator('input[name="ai_boxes"][value="Cursor"]').isChecked()).toBe(true);
    const selected = await page.evaluate(
      "Array.prototype.map.call(document.getElementById('ai').selectedOptions, function (o) { return o.value; })",
    );
    expect(selected).toEqual(["Claude", "Cursor"]);
  });

  it("REFUSES a checkbox group whose boxes carry no value, rather than ticking the wrong ones (9e2933a)", async () => {
    // The `multi_select` half of 9e2933a's rule, and a hole this ticket
    // found rather than made: the guard for this shape had been in
    // `memberLocator` since child #5 and NOTHING pinned it -- deleting it
    // outright survived the whole suite, because no captured form ships a
    // value-less checkbox GROUP.
    //
    // It matters for the same reason the radio case does: all three boxes
    // publish the key "on", so `options.includes(optionValue)` is true for
    // every one of them and ApplyBot would tick ALL THREE -- claiming the
    // user uses a tool she said she does not.
    await page.goto(`${server.origin}/valueless-checkbox-group`);
    const preferences: ApplicationPreferences = {
      ...sentinelPreferences(),
      aiToolsUsed: ["Claude", "Cursor"],
    };
    const prepared = await prepare(page, { preferences });
    // The measurement this rests on: the group really is value-less, and
    // the plan really does intend to answer it.
    const group = prepared.inventory.controls.find((control) => control.domName === "ai_boxes");
    expect(group?.kind).toBe("multi_select");
    expect(group?.options?.map((option) => option.value)).toEqual(["on", "on", "on"]);
    expect(
      prepared.plan.entries.some(
        (entry) => entry.controlId === group?.controlId && entry.action === "fill",
      ),
    ).toBe(true);

    const error = await createFillStep({ deps: testDeps({ preferences }) })(
      page,
      prepared.job,
      prepared,
    ).catch((err: unknown) => err);

    expect(error).toBeInstanceOf(ControlNotOperableError);
    expect((error as Error).message).toMatch(/cannot be told apart/);
    // AND NOTHING WAS TICKED OR UNTICKED. The box the form shipped
    // pre-ticked is still ticked: a refusal leaves the form as it found it.
    const checked = (await page.evaluate(
      "Array.prototype.map.call(document.querySelectorAll('input[name=ai_boxes]'), function (b) { return b.checked; })",
    )) as boolean[];
    expect(checked).toEqual([false, true, false]);
  });

  it("stops pre-submit when a multiple-select did not keep the options it was given", async () => {
    // Read-back's own job on this shape: the page is told to select two
    // options and then one is taken away behind ApplyBot's back. Nothing
    // about this is `:invalid` -- a required multi-select with one option
    // chosen satisfies the browser -- so only the comparison against the
    // plan can see it.
    await page.goto(`${server.origin}/multi-choice`);
    const preferences: ApplicationPreferences = {
      ...sentinelPreferences(),
      aiToolsUsed: ["Claude", "Cursor"],
    };
    const prepared = await prepare(page, { preferences });
    const fill = createFillStep({ deps: testDeps({ preferences }) });
    // Deselect one as soon as the select is touched.
    await page.evaluate(
      "document.getElementById('ai').addEventListener('change', function () { this.options[2].selected = false; })",
    );
    const error = await fill(page, prepared.job, prepared).catch((err: unknown) => err);
    expect(error).toBeInstanceOf(ReadBackMismatchError);
    // THE READ-BACK's OWN SENTENCE. `assertNothingInvalid` throws the same
    // class, so an instanceof check alone can be satisfied by step 9 when
    // step 8 is what is under test -- which is exactly how mutation M3
    // survived its first round on the text-box case.
    expect((error as Error).message).toMatch(/not the ones selected now/);
  });

  it("reads the file back against what it attached, not against the plan's older copy", async () => {
    // A user who renames or replaces their resume between `plan` and
    // `fill` is a normal thing, not an attack: `fill` loads the row again
    // and attaches what is there now. Comparing that against the name
    // `plan` recorded would fail a job that attached exactly the right
    // file.
    await page.goto(`${server.origin}/fillable`);
    const prepared = await prepare(page, { resumeFileName: "the-old-name.docx" });
    const outcome = await createFillStep({ deps: testDeps() })(page, prepared.job, prepared);
    expect(outcome).toEqual({ kind: "hold" });
    const attached = (await page.evaluate(
      "document.getElementById('resume').files[0].name",
    )) as string;
    expect(attached).toBe(SENTINEL_RESUME_NAME);
    expect(prepared.resume?.fileName).toBe("the-old-name.docx");
  });

  it("stops rather than guessing when the chosen resume has gone", async () => {
    await page.goto(`${server.origin}/fillable`);
    const prepared = await prepare(page);
    const error = await createFillStep({ deps: testDeps({ resumeBytes: null }) })(
      page,
      prepared.job,
      prepared,
    ).catch((err: unknown) => err);
    expect(error).toBeInstanceOf(ControlNotOperableError);
    expect((error as Error).message).toMatch(/no longer there/);
  });

  it("TICKET `a15cda7`: ATTACHES a TAILORED resume, asking for it by its own id space and nothing else", async () => {
    // WHAT THIS REPLACED, because the deletion is the fix and a reader should
    // not have to go to git for it: until `a15cda7` this test asserted the
    // opposite -- that `fill` REFUSED a `tailored:`-prefixed id by name,
    // "before asking the resumes table for a row that cannot be in it". The
    // refusal was honest about a real gap (`loadResumeFile` resolved only
    // `resumes.id`) and it fired in the worst possible place: at the resume
    // control, which `fill` reaches in INVENTORY ORDER, i.e. after the user's
    // name and email were already in the employer's live page.
    //
    // WHAT IS PINNED NOW, and the second half is what stops the id spaces
    // being quietly merged by a future edit to THIS file:
    //
    //   - the tailored file is attached, with its own name, and the job
    //     reaches the end of `fill` (`{ kind: "hold" }` since ticket
    //     35b79cd, i.e. the page is held open for the user to press Submit
    //     -- the submit boundary is still `submit`'s to cross, and her
    //     press is now what asks for it);
    //   - `fill` asked for it by the PREFIXED id, verbatim. This module does
    //     not know which table an id lives in and must not learn: stripping
    //     the prefix here, or routing on it here, would put the id-space
    //     rule in a second place. ./index.ts owns it, and
    //     test/applybot-tailored-resume-attach.test.ts pins that it resolves
    //     against real rows.
    await page.goto(`${server.origin}/fillable`);
    const prepared = await prepare(page);
    const asked: { userId: string; applicationId: string; resumeId: string }[] = [];
    const tailoredId = "tailored:00000000-0000-4000-8000-00000000000b";
    const deps: SubmissionDependencies = {
      ...testDeps(),
      async loadResumeFile(job, resumeId: string) {
        asked.push({ userId: job.userId, applicationId: job.applicationId, resumeId });
        return {
          fileName: "invented-tailored.docx",
          contentType: DOCX,
          bytes: Buffer.from("PK invented tailored docx fixture"),
        };
      },
    };
    const outcome = await createFillStep({ deps })(page, prepared.job, {
      ...prepared,
      resume: {
        resumeId: tailoredId,
        fileName: "invented-tailored.docx",
        contentType: DOCX,
      },
    });

    expect(outcome).toEqual({ kind: "hold" });
    // THE PREFIX SURVIVED THE TRIP, and the loader was given the job's own
    // user AND application -- a `tailored_resumes` row belongs to an
    // application, so the second one is what makes resolving it possible at
    // all.
    expect(asked).toEqual([
      {
        userId: prepared.job.userId,
        applicationId: prepared.job.applicationId,
        resumeId: tailoredId,
      },
    ]);
    // And the file is really on the control, under the TAILORED name rather
    // than this file's sentinel base-resume one.
    const attached = (await page.evaluate(
      "document.getElementById('resume').files[0].name",
    )) as string;
    expect(attached).toBe("invented-tailored.docx");
    expect(attached).not.toBe(SENTINEL_RESUME_NAME);
  });

  it("TICKET `a15cda7`: stops on a TAILORED resume that has gone, with the SAME sentence as a base one", async () => {
    // The one refusal still reachable at attach time, and it is not
    // tailored-specific: the row vanished between `plan` and `fill`. The
    // point of this test is that the sentence does not special-case the id
    // space -- a user does not need to know which table her file was in --
    // and that the capability refusal that used to live here is gone.
    await page.goto(`${server.origin}/fillable`);
    const prepared = await prepare(page);
    const deps: SubmissionDependencies = {
      ...testDeps(),
      async loadResumeFile() {
        return null;
      },
    };
    const error = await createFillStep({ deps })(page, prepared.job, {
      ...prepared,
      resume: {
        resumeId: "tailored:00000000-0000-4000-8000-00000000000b",
        fileName: "invented-tailored.docx",
        contentType: DOCX,
      },
    }).catch((err: unknown) => err);

    expect(error).toBeInstanceOf(ControlNotOperableError);
    expect((error as Error).message).toMatch(/no longer there/);
    // The retired sentence, named so a revert reintroducing the guard fails
    // here rather than silently passing.
    expect((error as Error).message).not.toMatch(/tailored for this job yet/);
  });

  it("refuses to click a submit button that moved while the form was being filled", async () => {
    await page.goto(`${server.origin}/fillable`);
    const prepared = await prepare(page);
    // The page relabels its own button mid-fill -- the shape a re-render
    // takes. Nothing else about the element changes, so cardinality alone
    // would be satisfied.
    await page.evaluate(
      "document.querySelector('#application-form button[type=submit]').textContent = 'Continue'",
    );
    await expect(
      createFillStep({ deps: testDeps() })(page, prepared.job, prepared),
    ).rejects.toThrow(/submit button before filling it, and that button has changed/);
  });
});

// ==========================================================================
// 5. The three captured vendor forms. These are the tests that can be
// wrong in a way the hand-written ones cannot.
// ==========================================================================

describe("plan, against the three captured vendor forms", () => {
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

  /**
   * THE RESIDUAL CHILD #4 COULD NOT CLOSE, MEASURED RATHER THAN ARGUED --
   * AND THE DECISION NOT TO CLOSE IT, WRITTEN WHERE IT SURVIVES.
   *
   * `resolveControl` fingerprints a control by tag, type, `id`, `name` and
   * -- for radios and checkboxes only -- `value`. Two controls identical on
   * all of those can still swap positions without the check noticing, and
   * `assertHandleIdentity`'s own comment hands that residual to this
   * ticket. Design §3's first-named option is "the live
   * `ElementHandle`/`Locator`".
   *
   * THIS TICKET KEEPS THE POSITIONAL PATH PLUS THE FINGERPRINT. Four
   * reasons, in the order they decided it:
   *
   *  1. The residual is NOT REACHABLE on any ATS ApplyBot has measured,
   *     which is what this test asserts: 58 controls across the three
   *     captured vendor forms, not one colliding pair. Every field control
   *     on those forms carries a distinguishing `id` or `name`.
   *  2. §3 conflates two different things. A Playwright `Locator` is NOT a
   *     live reference -- its own typings say "every time the element is
   *     used, up-to-date DOM element is located" -- so "hold a Locator" is
   *     exactly what this code already does. Only an `ElementHandle`
   *     ("represents an in-page DOM element") is live.
   *  3. An `ElementHandle` trades this failure for a different one: a
   *     handle whose element is unmounted and remounted is DETACHED, and
   *     operating it throws. That fails closed, like the value-attribute
   *     issue child #4 found, so it is not a disaster -- but it is a new
   *     class of stop on vendors that re-render (Ashby re-renders after a
   *     resume attach), traded for a collision that does not occur.
   *  4. The cost is a child-#4-sized rewrite: `page.evaluate` cannot return
   *     element handles, so the probe would need `evaluateHandle` plus
   *     per-element property reads, dismantling the "facts in the page,
   *     decisions in Node" split that makes the untyped half safe.
   *
   * What belongs in the suite is the ALARM for reason 1. If a fixture
   * re-capture ever introduces a colliding pair, this fails, and the
   * trade-off gets re-decided with a real example in hand instead of in the
   * abstract.
   */
  it("no two controls on any captured vendor form share an identity fingerprint", async () => {
    for (const vendor of ["greenhouse", "lever", "ashby"] as const) {
      await page.goto(server.urlFor(CAPTURED_FORMS[vendor]));
      const context = await readAtsContext(page);
      const { inventory, handles } = await readFieldInventory(page, context.resolution.adapter);
      const owners = new Map<string, Set<string>>();
      for (const [controlId, handle] of handles) {
        for (const member of handle.members) {
          const print = member.fingerprint;
          const key = JSON.stringify([
            print.tag,
            print.type,
            print.domId,
            print.domName,
            // Exactly what resolveControl compares, and only for the two
            // kinds where it compares it (React 18 rewrites the attribute
            // on a controlled text input -- child #4 measured that).
            print.type === "radio" || print.type === "checkbox" ? print.optionValue : null,
          ]);
          const already = owners.get(key) ?? new Set<string>();
          already.add(controlId);
          owners.set(key, already);
        }
      }
      const collisions = [...owners.entries()].filter(([, ids]) => ids.size > 1);
      expect(collisions, `${vendor}: ${JSON.stringify(collisions)}`).toEqual([]);
      // The count is asserted too, so a fixture that stopped rendering its
      // controls could not make the check above vacuously true.
      expect(inventory.controls.length).toBeGreaterThan(10);
    }
  }, 60_000);

  for (const vendor of ["greenhouse", "lever", "ashby"] as const) {
    it(`resolves ${vendor}'s submit control uniquely and puts no user data in the page`, async () => {
      await page.goto(server.urlFor(CAPTURED_FORMS[vendor]));
      const recorded: ApplyBotPlanRecord[] = [];
      const outcome = await createPlanStep({
        deps: testDeps({ recorded }),
        submissionMode: "prep_only",
        fillCapability: "absent",
        userPresence: "present",
      })(page, fakeJob({ jobUrl: server.urlFor(CAPTURED_FORMS[vendor]) }));

      // Every one of these forms has questions ApplyBot will not answer
      // (an attestation, an essay, a captcha), so the plan is a plan with
      // asks -- but the submit control still resolves, which is what this
      // asserts and what §5.1 step 5 is about.
      expect(outcome.kind).toBe("prepared-only");
      expect(recorded[0].vendor).toBe(vendor);
      expect(recorded[0].submitControlLabel).toBe("submit application");
      expect(recorded[0].plan.entries.length).toBeGreaterThan(5);

      const held = (await page.evaluate(
        "(() => { const parts = [document.documentElement.outerHTML]; for (const el of document.querySelectorAll('input, textarea, select')) { parts.push(String(el.value)); } return parts.join('\\u0000'); })()",
      )) as string;
      for (const sentinel of everySentinel()) {
        expect(held, `${vendor} page holds ${sentinel}`).not.toContain(sentinel);
      }
    }, 60_000);
  }
});

// ==========================================================================
// Ticket 0c6494c: the plan carries an option's visible LABEL alongside its
// submission value, so a vendor that ships radio/checkbox inputs with no
// `value=` attribute does not force the plan a human reads to show HTML's
// own value-less-checkbox default ("on") in place of the answer the
// control's label actually describes ("Yes", "He/Him", ...).
//
// Every assertion below runs against the REAL committed captures, not a
// hand-written fixture -- the ticket's own instruction, because a fixture
// written for this ticket would only prove agreement with itself. Two
// things were measured here, rather than assumed, before writing the fix:
//
//   1. ashby.html's own capture has NO literal two-option yes/no
//      radio/checkbox group. Its three EEOC demographic questions (gender,
//      race, veteran status) sit behind Ashby's progressive-disclosure
//      toggle and never reach `readFieldInventory`'s rendered-and-visible
//      walk at all in this static capture -- only the five-option pronoun
//      question does. So the real-capture test below exercises THAT
//      control: still a genuine, measured instance of every option on a
//      real Ashby radio group sharing the identical "on" fallback value,
//      just not literally phrased as yes/no. The literal yes/no case
//      (`isBooleanControl`/`yesNoOptionFor` with an Ashby-shaped "on"
//      value) is covered directly below it with the project's normal
//      hand-built-InventoryControl style, the same style every other test
//      in this suite's sibling file (applybot-fill-plan.test.ts) uses for
//      the rule table -- consistent with "do not hand-write a fixture"
//      being about the FORM capture, not about every unit-level check.
//   2. lever.html's real two-option yes/no radio group (a bespoke
//      "work night shift" question) already carries real, human-readable
//      DOM values ("Yes"/"No"), and greenhouse.html's capture has no
//      radio/checkbox/multi_select controls at all -- so there is nothing
//      for this ticket to regress on either vendor, and the tests below
//      assert exactly that.
// ==========================================================================
describe("ticket 0c6494c: a plan's option carries a label, not just the DOM value", () => {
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

  const CHOICE_KINDS = new Set(["radio_group", "checkbox", "multi_select"]);

  it("reproduces the measurement: every one of ashby's real choice options shares the DOM fallback value, lever's real yes/no carries a genuine one, and greenhouse has no choice controls at all", async () => {
    await page.goto(server.urlFor(CAPTURED_FORMS.ashby));
    const ashbyContext = await readAtsContext(page);
    const { inventory: ashbyInventory } = await readFieldInventory(
      page,
      ashbyContext.resolution.adapter,
    );
    const ashbyChoiceOptions = ashbyInventory.controls
      .filter((control) => CHOICE_KINDS.has(control.kind))
      .flatMap((control) => control.options ?? []);
    // The ticket's own measurement, re-run against the live DOM rather
    // than raw markup: every option on every real ashby choice control
    // this extractor can see carries HTML's own value-less fallback.
    expect(ashbyChoiceOptions.length).toBeGreaterThan(0);
    expect(ashbyChoiceOptions.every((option) => option.value === "on")).toBe(true);
    // The positive control: the labels are NOT all identical, so the
    // options really are distinguishable to a human -- just not by value.
    expect(new Set(ashbyChoiceOptions.map((option) => option.label)).size).toBeGreaterThan(1);

    await page.goto(server.urlFor(CAPTURED_FORMS.lever));
    const leverContext = await readAtsContext(page);
    const { inventory: leverInventory } = await readFieldInventory(
      page,
      leverContext.resolution.adapter,
    );
    const leverChoiceOptions = leverInventory.controls
      .filter((control) => CHOICE_KINDS.has(control.kind))
      .flatMap((control) => control.options ?? []);
    expect(leverChoiceOptions.length).toBeGreaterThan(0);
    // The regression check: lever was already correct, and must stay so.
    expect(leverChoiceOptions.every((option) => option.value !== "on")).toBe(true);

    await page.goto(server.urlFor(CAPTURED_FORMS.greenhouse));
    const ghContext = await readAtsContext(page);
    const { inventory: ghInventory } = await readFieldInventory(page, ghContext.resolution.adapter);
    expect(ghInventory.controls.filter((control) => CHOICE_KINDS.has(control.kind))).toEqual([]);
    expect(ghInventory.controls.length).toBeGreaterThan(10);
  }, 60_000);

  it('carries "He/Him" for ashby\'s real pronoun question, whose every real DOM value is the "on" fallback', async () => {
    await page.goto(server.urlFor(CAPTURED_FORMS.ashby));
    const context = await readAtsContext(page);
    const { inventory } = await readFieldInventory(page, context.resolution.adapter);
    const pronounControl = inventory.controls.find((control) => control.kind === "radio_group");
    expect(pronounControl, "ashby.html's real pronoun question").toBeDefined();
    if (!pronounControl) return;

    // The measured defect, on this exact real control: every option's DOM
    // value is "on", so the value alone cannot tell He/Him from She/Her
    // from any of the others.
    expect(pronounControl.options?.map((option) => option.value)).toEqual([
      "on",
      "on",
      "on",
      "on",
      "on",
    ]);
    expect(pronounControl.options?.map((option) => option.label)).toEqual([
      "He/Him",
      "She/Her",
      "They/Them",
      "Prefer not to say",
      "Not represented here",
    ]);

    const claims = claimStructuralAll(inventory.controls);
    const pronounClaim = claims.find((claim) => claim.controlId === pronounControl.controlId);
    expect(pronounClaim, "structural.ts's own pronoun rule should claim this real control").toEqual(
      { controlId: pronounControl.controlId, preferenceKey: "pronouns", polarity: "direct" },
    );

    const disclosures: VoluntaryDisclosures = {
      race: null,
      gender: null,
      veteranStatus: null,
      disabilityStatus: null,
      pronouns: "he_him",
    };
    const plan = buildFillPlan({
      inventory,
      preferences: DEFAULT_APPLICATION_PREFERENCES,
      disclosures,
      postedSalaryRange: null,
      resume: null,
      maxAnnualSalaryUsd: 10_000_000,
      structuralClaims: claims,
      semantic: await agreeingMapper().map({ inventory }),
      priorAnswers: [],
      savedAnswers: [],
      employerName: null,
    });
    const pronounEntry = plan.entries.find(
      (planEntry) => planEntry.controlId === pronounControl.controlId,
    );
    expect(pronounEntry).toMatchObject({
      action: "fill",
      preferenceKey: "pronouns",
      // The bug, reproduced end to end: before the fix, this `value` is
      // ALL the plan carried, and "on" is indistinguishable from any of
      // the other four options.
      value: { kind: "option", option: "on" },
    });
    if (pronounEntry?.action !== "fill") throw new Error("expected a fill entry");
    // The fix: the label travels alongside the value, all the way out to
    // the plan a human reads.
    expect(pronounEntry.value).toMatchObject({ optionLabel: "He/Him" });
  }, 60_000);

  it("does not regress lever's real yes/no question: its DOM already carries a real, human-readable value", async () => {
    await page.goto(server.urlFor(CAPTURED_FORMS.lever));
    const context = await readAtsContext(page);
    const { inventory } = await readFieldInventory(page, context.resolution.adapter);
    const nightShift = inventory.controls.find((control) =>
      control.visibleLabel.includes("night shift"),
    );
    expect(nightShift, "lever.html's real night-shift yes/no question").toBeDefined();
    if (!nightShift) return;

    expect(nightShift.options?.map((option) => option.value)).toEqual(["Yes", "No"]);
    expect(isBooleanControl(nightShift)).toBe(true);
    // The "must not regress" half of the ticket: a vendor whose DOM
    // already carries a real, human-readable value keeps carrying it as
    // BOTH the value and the label -- the fix adds a field, it does not
    // change what was already correct.
    expect(yesNoOptionFor(nightShift, true)).toEqual({ value: "Yes", label: "Yes" });
    expect(yesNoOptionFor(nightShift, false)).toEqual({ value: "No", label: "No" });
  }, 60_000);

  it("greenhouse has no radio/checkbox-shaped control at all, so nothing here applies", async () => {
    await page.goto(server.urlFor(CAPTURED_FORMS.greenhouse));
    const context = await readAtsContext(page);
    const { inventory } = await readFieldInventory(page, context.resolution.adapter);
    expect(inventory.controls.filter((control) => CHOICE_KINDS.has(control.kind))).toEqual([]);
    expect(inventory.controls.length).toBeGreaterThan(10);
  }, 60_000);

  it('a hand-built Ashby-shaped yes/no control (the literal case the ticket named): "on" for both options, distinguished only by label', () => {
    // ashby.html's own capture has no LITERAL two-option yes/no control
    // (see the block comment above) -- its EEOC radios never reach the
    // inventory, and its one real radio group (pronouns) has five
    // options. This test fills that one gap with the exact shape
    // `inventory.ts:302`'s `?? "on"` fallback produces for a real
    // Ashby-style yes/no control, in the same hand-built-InventoryControl
    // style every other rule-table test in this suite's sibling file
    // uses -- not a second HTML fixture.
    const control = {
      controlId: "ctl-auth",
      kind: "radio_group" as const,
      required: true,
      visibleLabel: "Authorized to work?",
      options: [
        { value: "on", label: "Yes" },
        { value: "on", label: "No" },
      ],
    };
    expect(isBooleanControl(control)).toBe(true);
    const yes = yesNoOptionFor(control, true);
    const no = yesNoOptionFor(control, false);
    // The bug, named directly: without the fix, this is "on" -- it is not
    // "Yes", and it is indistinguishable from the "No" answer right next
    // to it, which is also "on".
    expect(yes).toEqual({ value: "on", label: "Yes" });
    expect(no).toEqual({ value: "on", label: "No" });
    expect(yes?.value).toBe(no?.value);
    expect(yes?.label).not.toBe(no?.label);
  });
});

// ==========================================================================
// 6. Design §4.4's posting-relative salary rows, and the seam that feeds
// them.
//
// WHY THIS BLOCK EXISTS AT ALL. `buildSubmissionDependencies`'s
// `postedSalaryRange` returns a constant `null` today, because nothing in
// the schema stores a posting's pay range -- so every range-relative
// preference degrades to `salary_no_posting_range`. Ticket `13990ad` adds
// the storage, and the comment next to that line says it is "the one line
// that changes when it lands".
//
// A COMMENT IS NOT A TEST, and this project has watched that exact promise
// go unkept: child #2's salary rules were correct and tested for days while
// their input never arrived, which is why `13990ad` was filed. So the two
// halves are pinned here instead -- that the seam is consulted and its
// answer reaches the plan (which a stub satisfies), and that the stub is
// still a stub (which FAILS the moment the storage exists, forcing the
// wire-up rather than leaving it to memory).
// ==========================================================================

describe("the posted salary range reaches the plan (design §4.4)", () => {
  let browser: Browser;
  let server: FixtureServer;
  let page: Page;

  /** FILLABLE_FORM plus one required pay box. */
  const WITH_SALARY = FILLABLE_FORM.replace(
    "<fieldset",
    '<div class="field"><label for="salary">Desired Salary *</label><input id="salary" name="salary" type="number" required></div><fieldset',
  );

  beforeAll(async () => {
    browser = await chromium.launch({ headless: true });
    server = await startFixtureServer((method) =>
      method === "GET" ? { body: WITH_SALARY } : { body: "ok" },
    );
    page = await browser.newPage();
  }, 60_000);

  afterAll(async () => {
    await browser?.close();
    await server?.close();
  });

  const rangeRelative: ApplicationPreferences = {
    ...sentinelPreferences(),
    salaryAsk: "range_midpoint",
    minAnnualSalaryUsd: null,
  };

  async function planWith(range: PostedSalaryRange | null): Promise<{
    record: ApplyBotPlanRecord;
    askedFor: string[];
  }> {
    await page.goto(`${server.origin}/with-salary`);
    const recorded: ApplyBotPlanRecord[] = [];
    const askedFor: string[] = [];
    await createPlanStep({
      deps: testDeps({
        recorded,
        preferences: rangeRelative,
        postedSalaryRange: range,
        salaryRangeAskedFor: askedFor,
      }),
      submissionMode: "prep_only",
      fillCapability: "absent",
      userPresence: "present",
    })(page, fakeJob({ jobUrl: `${server.origin}/with-salary` }));
    return { record: recorded[0], askedFor };
  }

  it("asks the seam for THIS application's range, and answers the pay question from it", async () => {
    const { record, askedFor } = await planWith({ minUsd: 150_000, maxUsd: 190_000 });

    // Consulted, and per application -- not per user and not per worker.
    expect(askedFor).toEqual(["00000000-0000-4000-8000-000000000003"]);
    const salary = record.plan.entries.find((entry) => entry.preferenceKey === "salaryAsk");
    expect(salary).toMatchObject({
      action: "fill",
      derivation: "salary_range_midpoint",
      value: { kind: "number", number: 170_000 },
    });
  });

  it("degrades to an ask when there is no range, naming the POSTING as the reason", async () => {
    // The other half of the same assertion: if `plan` ignored the seam and
    // hard-coded null, the test above would fail; if it ignored the seam
    // and hard-coded a range, this one would.
    const { record } = await planWith(null);
    const salary = record.plan.entries.find((entry) => entry.preferenceKey === "salaryAsk");
    expect(salary).toMatchObject({ action: "ask", reason: "salary_no_posting_range" });
  });
});

// ==========================================================================
// Ticket 9e2933a: `fill` refuses a real Ashby radio group whose options
// cannot be told apart, and says why.
//
// `resolveControl` already refuses this (the property is pinned against
// the capture in test/applybot-field-inventory.test.ts). What is pinned
// HERE is the sentence that reaches the user: a bare `resolveControl`
// refusal arrives through `applyValue`'s catch as "the option value could
// not be set (ControlUniquenessError)", which tells someone watching
// ApplyBot stall nothing at all.
// ==========================================================================
describe("ticket 9e2933a: fill stops on an unaddressable option, naming the real reason", () => {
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

  const PRONOUNS_HE_HIM: VoluntaryDisclosures = {
    race: null,
    gender: null,
    veteranStatus: null,
    disabilityStatus: null,
    pronouns: "he_him",
  };

  it("ticks NOTHING on ashby's real five-option pronoun question and says the options cannot be told apart", async () => {
    await page.goto(server.urlFor(CAPTURED_FORMS.ashby));
    // Every piece of evidence here is real: the captured page, the
    // inventory read from its rendered DOM, the handles, and the fill
    // entry the production planner built for it.
    const prepared = await prepare(page, { disclosures: PRONOUNS_HE_HIM });
    const pronounEntry = prepared.plan.entries.find(
      (entry) => entry.action === "fill" && entry.preferenceKey === "pronouns",
    );
    expect(
      pronounEntry,
      "the real planner should fill ashby's real pronoun question",
    ).toBeDefined();
    if (pronounEntry === undefined || pronounEntry.action !== "fill") return;
    // The value the plan carries, measured rather than assumed -- this is
    // what `fill` has to address the control WITH.
    expect(pronounEntry.value).toMatchObject({
      kind: "option",
      option: "on",
      optionLabel: "He/Him",
    });

    // THE REAL ASHBY FORM ALWAYS PAUSES at step 6 -- it has an essay, an
    // attestation and a captcha -- so step 7 is reached by narrowing the
    // REAL plan to this one REAL entry. Nothing about the page, the
    // handles or the entry is invented.
    const narrowed: PreparedApplication = {
      ...prepared,
      plan: { ...prepared.plan, questions: [], entries: [pronounEntry] },
    };
    const error = await createFillStep({ deps: testDeps() })(page, prepared.job, narrowed).catch(
      (err: unknown) => err,
    );

    expect(error).toBeInstanceOf(ControlNotOperableError);
    const stop = error as ControlNotOperableError;
    expect(stop.message).toMatch(/cannot be told apart/);
    expect(stop.message).toMatch(/will not guess/);
    // The label the human reads, so the stop points at a question she can
    // find on the form.
    expect(stop.message).toContain("pronouns");

    // AND THE POINT OF THE REFUSAL: no radio was ticked. A `find` on the
    // published key would have ticked the FIRST one -- "He/Him" happens to
    // be right for this fixture's stored answer, which is exactly why this
    // asserts the COUNT and not the identity: with "she_her" stored it
    // would have been wrong, and nothing downstream could have seen it.
    const checked = (await page.evaluate(
      "document.querySelectorAll('input[type=radio]:checked').length",
    )) as number;
    expect(checked).toBe(0);
  }, 60_000);

  it("does not stop lever's real yes/no question, whose options carry a real value", async () => {
    // The counterweight: the same guard, on the vendor where the fallback
    // never applies, must let the fill through. A refusal that stops a
    // form that is fine is the same outage in the other direction.
    //
    // Lever's night-shift question is an ASK under the default preference
    // set (nothing stored answers it), so the entry below is assembled
    // from the ask's OWN option list -- which `readFieldInventory` read
    // out of the real captured DOM, values and all. The controlId, the
    // handle, the page and the option string are all the capture's.
    await page.goto(server.urlFor(CAPTURED_FORMS.lever));
    const prepared = await prepare(page);
    const nightShift = prepared.inventory.controls.find((control) =>
      control.visibleLabel.includes("night shift"),
    );
    expect(nightShift, "lever.html's real night-shift question").toBeDefined();
    if (!nightShift) return;
    expect(nightShift.kind).toBe("radio_group");
    // Real values on a real capture -- the precondition this test rests on.
    expect(nightShift.options?.map((option) => option.value)).toEqual(["Yes", "No"]);
    const chosen = nightShift.options?.[1];
    if (chosen === undefined) return;

    const narrowed: PreparedApplication = {
      ...prepared,
      plan: {
        ...prepared.plan,
        questions: [],
        entries: [
          {
            action: "fill",
            controlId: nightShift.controlId,
            label: nightShift.visibleLabel,
            // Not a preference-backed answer -- this is the real control
            // and the real option, answered for the sake of reaching step
            // 7 on a vendor whose values are genuine.
            preferenceKey: "canStartImmediately",
            derivation: "stored",
            polarity: "direct",
            value: { kind: "option", option: chosen.value, optionLabel: chosen.label },
          },
        ],
      },
    };
    // The narrowed plan leaves the form's OTHER required fields empty, so
    // step 9's validation sweep stops the job afterwards. That is expected
    // and is asserted below -- what matters here is what happened at step
    // 7, BEFORE it.
    const result = await createFillStep({ deps: testDeps() })(page, prepared.job, narrowed).catch(
      (err: unknown) => err,
    );

    // Really ticked, and really the option the plan named -- not the first
    // one, and not nothing, which is what a guard firing here would have
    // produced.
    const checkedValue = (await page.evaluate(
      "(document.querySelector('input[type=radio]:checked') || {}).value",
    )) as string;
    expect(checkedValue).toBe("No");
    // And the stop is the validation sweep's, not this ticket's refusal.
    expect(result).toBeInstanceOf(ReadBackMismatchError);
    expect(result).not.toBeInstanceOf(ControlNotOperableError);
    expect(String((result as Error).message)).not.toMatch(/cannot be told apart/);
  }, 60_000);
});

// ==========================================================================
// 6. TICKET 551ddf0: THE PAUSE/ANSWER/RESUME LOOP, END TO END, AGAINST A REAL
//    PAGE -- for the EMPLOYER's own questions rather than the resume choice.
//
// Nicole, 2026-12-30, on the loop this closes: "I like the way you print out
// everything that went wrong, and then the user can update it, and then when
// it gets resumed, it can just try again." `988c9c9` made that true for the
// one question ApplyBot authors itself. For everything else it was false:
// `loadAnswers` read preferences and voluntary disclosures only, so an answer
// typed into a card was saved, displayed, and ignored by the next plan.
//
// Measured on her live data, 2026-12-31: 19 question rows on one job -- the
// same six questions in three rounds, 13 answered -- at ~$0.22 a press.
//
// WHY THIS IS THE WHOLE LOOP AND NOT HALF OF IT: pass one is a real `fill`
// against a real Chromium page that PAUSES before typing anything, and pass
// two is a real `fill` that types the user's own answer into the real DOM and
// passes `fill`'s own read-back on it. The DATABASE half -- which of a job's
// rows the planner may read -- is pinned in
// test/applybot-choose-resume.test.ts against a real Postgres.
//
// PRIVACY: the question and the answer below are invented. Neither is hers.
// ==========================================================================

describe("551ddf0: an employer's own question, answered once, is filled on the next pass", () => {
  let browser: Browser;
  let server: FixtureServer;
  let page: Page;

  const INVENTED_ANSWER = "an invented reply to an invented question";

  beforeAll(async () => {
    browser = await chromium.launch({ headless: true });
    server = await startFixtureServer(routeFor);
    page = await browser.newPage();
  }, 60_000);

  afterAll(async () => {
    await browser?.close();
    await server?.close();
  });

  it("WIRING: `plan` asks `deps.loadPriorAnswers` for THIS job and hands the result to the plan", async () => {
    // The one link the two passes below cannot see, because both build their
    // plan through `prepare` rather than through `createPlanStep`: that
    // `submission/plan.ts` actually CALLS the dependency, with the job, and
    // passes what it returns to `buildFillPlan`. A mutant that drops
    // `priorAnswers` from that call site -- or passes `[]` -- re-asks every
    // question forever and looks exactly like the defect this ticket fixes,
    // so it needs its own pin.
    await page.goto(`${server.origin}/employer-question`);
    const recorded: ApplyBotPlanRecord[] = [];
    const askedFor: string[] = [];
    const job = fakeJob({ jobUrl: `${server.origin}/employer-question` });
    const deps: SubmissionDependencies = {
      ...testDeps({ recorded }),
      async loadPriorAnswers(context) {
        askedFor.push(context.id);
        return [{ questionText: `${EMPLOYER_QUESTION_LABEL} *`, answer: INVENTED_ANSWER }];
      },
    };
    const outcome = await createPlanStep({
      deps,
      submissionMode: "prep_only",
      fillCapability: "absent",
      userPresence: "present",
    })(page, job);

    expect(outcome.kind).toBe("prepared-only");
    // Asked once, for THIS job's id -- not the application's, and not the
    // user's: the answer lives on `applybot_job_questions.job_id`.
    expect(askedFor).toEqual([job.id]);
    expect(recorded).toHaveLength(1);
    expect(recorded[0].plan.questions).toEqual([]);
    expect(
      recorded[0].plan.entries.find((entry) => entry.label === `${EMPLOYER_QUESTION_LABEL} *`),
    ).toMatchObject({
      action: "fill",
      value: { kind: "text", text: INVENTED_ANSWER },
      derivation: "user_answer",
    });
  });

  it("PASS ONE: it pauses on the question, and types NOTHING into the form", async () => {
    // The control for the pass below. Without it, "it did not ask" proves
    // nothing -- a control that never asked cannot stop asking.
    await page.goto(`${server.origin}/employer-question`);
    const prepared = await prepare(page);
    const outcome = await createFillStep({ deps: testDeps() })(page, prepared.job, prepared);

    expect(outcome.kind).toBe("pause");
    if (outcome.kind !== "pause") throw new Error("unreachable");
    expect(outcome.questions.map((question) => question.questionText)).toEqual([
      `${EMPLOYER_QUESTION_LABEL} *`,
    ]);
    expect(outcome.questions[0].kind).toBe("field");
    expect(outcome.questions[0].controlKind).toBe("text");
    // §6.8: the pause happens BEFORE anything is typed, so the answerable
    // box and the one the preferences cover are both still empty.
    expect(await page.locator("#q1").inputValue()).toBe("");
    expect(await page.locator("#first_name").inputValue()).toBe("");
  });

  it("PASS TWO: the answer is typed into the real form, and the question is not asked again", async () => {
    await page.goto(`${server.origin}/employer-question`);
    const prepared = await prepare(page, {
      // The question text as the ROW stored it -- which is the control's
      // visible label verbatim, trailing asterisk and all, because
      // `buildQuestion` writes `control.visibleLabel.trim()` and nothing
      // tidies it on the way to the database.
      priorAnswers: [{ questionText: `${EMPLOYER_QUESTION_LABEL} *`, answer: INVENTED_ANSWER }],
    });

    // The plan has nothing left to ask, and says where the value came from.
    expect(prepared.plan.questions).toEqual([]);
    const consumed = prepared.plan.entries.find((entry) => entry.controlId === "ctl-2");
    expect(consumed).toMatchObject({
      action: "fill",
      label: `${EMPLOYER_QUESTION_LABEL} *`,
      value: { kind: "text", text: INVENTED_ANSWER },
      derivation: "user_answer",
      preferenceKey: null,
    });

    // ON MAIN THIS NEVER ARRIVES: `fill` pauses while any question remains,
    // so a question nothing could consume paused every pass, forever.
    const outcome = await createFillStep({ deps: testDeps() })(page, prepared.job, prepared);
    expect(outcome).toEqual({ kind: "hold" });

    // THE PIN: her answer is in the employer's own box, verbatim -- and it
    // got there through `fill`'s read-back, which compares the box against
    // the plan and throws on a mismatch.
    expect(await page.locator("#q1").inputValue()).toBe(INVENTED_ANSWER);
    // And the preference-derived box is untouched by any of this.
    expect(await page.locator("#first_name").inputValue()).toBe(SENTINELS.firstName);
  });

  it("PASS TWO WITH A REWORDED LABEL: it asks again, and the old answer reaches no box", async () => {
    // THE DESIGN QUESTION, against a real page. The question text is the only
    // handle an employer-authored field has -- the stored row carries no
    // control id -- and the employer may reword it between two reads. Filling
    // a reworded question from an answer to the old one sends the wrong thing
    // to a real employer and cannot be taken back; re-asking costs a click.
    await page.goto(`${server.origin}/employer-question`);
    const prepared = await prepare(page, {
      priorAnswers: [
        { questionText: "A different question only this employer asks *", answer: INVENTED_ANSWER },
      ],
    });

    expect(prepared.plan.questions.map((question) => question.text)).toEqual([
      `${EMPLOYER_QUESTION_LABEL} *`,
    ]);
    const outcome = await createFillStep({ deps: testDeps() })(page, prepared.job, prepared);
    expect(outcome.kind).toBe("pause");
    // Nothing was typed anywhere: the pause comes before the writes.
    expect(await page.locator("#q1").inputValue()).toBe("");
  });
});

// ==========================================================================
// TICKET 6aff263: an answer the user SAVED reaches a DIFFERENT employer's
// form, and the application that used it is counted.
//
// The unit tests in test/applybot-fill-plan.test.ts own the RULES -- which
// saved answers may be consumed and which are refused. These own the two
// links those cannot see, both of which are this ticket's own plumbing:
//
//   1. `submission/plan.ts` actually CALLS `deps.loadSavedAnswers` (for the
//      user) and `deps.employerName` (for the application), and hands both
//      to `buildFillPlan`. A mutant that drops either from that call site
//      stops cross-application reuse dead and looks exactly like a user who
//      has saved nothing.
//   2. `submission/fill.ts` calls `deps.recordSavedAnswerUses` with the
//      labels it actually filled from -- after the value is in the
//      employer's own box and has passed the read-back -- and with NOTHING
//      when the fill came from this job's own answer instead.
//
// PRIVACY: the question, the answer and both employers below are invented.
// ==========================================================================

describe("6aff263: a saved answer fills another employer's form, and the use is recorded", () => {
  let browser: Browser;
  let server: FixtureServer;
  let page: Page;

  const SAVED_ANSWER = "An invented field of study";
  const INVENTED_EMPLOYER = "Meridian Fabrication";

  beforeAll(async () => {
    browser = await chromium.launch({ headless: true });
    server = await startFixtureServer(routeFor);
    page = await browser.newPage();
  }, 60_000);

  afterAll(async () => {
    await browser?.close();
    await server?.close();
  });

  it("WIRING: `plan` asks for this USER's saved answers and this APPLICATION's employer, and uses both", async () => {
    await page.goto(`${server.origin}/saved-answer`);
    const recorded: ApplyBotPlanRecord[] = [];
    const employerNameAskedFor: string[] = [];
    const job = fakeJob({ jobUrl: `${server.origin}/saved-answer` });
    const savedAnswersAskedFor: string[] = [];
    const deps: SubmissionDependencies = {
      ...testDeps({ recorded, employerName: INVENTED_EMPLOYER, employerNameAskedFor }),
      async loadSavedAnswers(userId) {
        savedAnswersAskedFor.push(userId);
        return [{ questionText: `${SAVED_QUESTION_LABEL} *`, answer: SAVED_ANSWER }];
      },
    };
    const outcome = await createPlanStep({
      deps,
      submissionMode: "prep_only",
      fillCapability: "absent",
      userPresence: "present",
    })(page, job);

    expect(outcome.kind).toBe("prepared-only");
    // THE USER for the saved answers -- they outlive the application, which
    // is the whole point of them -- and THE APPLICATION for the employer
    // name, which is where `company` lives.
    expect(savedAnswersAskedFor).toEqual([job.userId]);
    expect(employerNameAskedFor).toEqual([job.applicationId]);
    expect(recorded).toHaveLength(1);
    expect(recorded[0].plan.questions).toEqual([]);
    expect(
      recorded[0].plan.entries.find((entry) => entry.label === `${SAVED_QUESTION_LABEL} *`),
    ).toMatchObject({
      action: "fill",
      value: { kind: "text", text: SAVED_ANSWER },
      derivation: "saved_answer",
    });
  });

  it("WITHOUT THE EMPLOYER NAME NOTHING IS REUSED: the same plan asks instead", async () => {
    // The gate in the safe direction, through the real call site: if the
    // employer-name plumbing is dropped, saved answers stop being used
    // rather than being used unchecked. `testDeps` answers `null` by
    // default, which is exactly what an unplumbed worker would pass.
    await page.goto(`${server.origin}/saved-answer`);
    const recorded: ApplyBotPlanRecord[] = [];
    const job = fakeJob({ jobUrl: `${server.origin}/saved-answer` });
    const deps: SubmissionDependencies = {
      ...testDeps({ recorded }),
      async loadSavedAnswers() {
        return [{ questionText: `${SAVED_QUESTION_LABEL} *`, answer: SAVED_ANSWER }];
      },
    };
    await createPlanStep({
      deps,
      submissionMode: "prep_only",
      fillCapability: "absent",
      userPresence: "present",
    })(page, job);

    expect(recorded[0].plan.questions.map((question) => question.text)).toEqual([
      `${SAVED_QUESTION_LABEL} *`,
    ]);
  });

  it("THE SAVED ANSWER IS TYPED INTO THE REAL BOX, AND THE APPLICATION IS COUNTED ONCE", async () => {
    await page.goto(`${server.origin}/saved-answer`);
    const prepared = await prepare(page, {
      employerName: INVENTED_EMPLOYER,
      savedAnswers: [{ questionText: `${SAVED_QUESTION_LABEL} *`, answer: SAVED_ANSWER }],
    });
    expect(prepared.plan.questions).toEqual([]);

    const savedAnswerUses: {
      context: { userId: string; applicationId: string };
      questionTexts: string[];
    }[] = [];
    const outcome = await createFillStep({ deps: testDeps({ savedAnswerUses }) })(
      page,
      prepared.job,
      prepared,
    );
    expect(outcome).toEqual({ kind: "hold" });

    // The answer is in the employer's own box, verbatim, having passed
    // `fill`'s read-back.
    expect(await page.locator("#q1").inputValue()).toBe(SAVED_ANSWER);

    // AND THE USE IS RECORDED -- once, for this application, naming the one
    // label it actually filled from. `recordSavedAnswerUses`'s own primary
    // key is what makes a re-fill idempotent; this pins that `fill` reports
    // the right thing in the first place.
    expect(savedAnswerUses).toEqual([
      {
        context: prepared.job,
        questionTexts: [`${SAVED_QUESTION_LABEL} *`],
      },
    ]);
  });

  it("RECORDS NOTHING when the fill came from this job's OWN answer rather than a saved one", async () => {
    // The falsifying half of the test above: a `fill` that reported every
    // filled label, or every `user_answer` fill, would count an application
    // as having "used" a saved answer the user never saved.
    await page.goto(`${server.origin}/saved-answer`);
    const prepared = await prepare(page, {
      employerName: INVENTED_EMPLOYER,
      priorAnswers: [{ questionText: `${SAVED_QUESTION_LABEL} *`, answer: SAVED_ANSWER }],
    });
    expect(
      prepared.plan.entries.find((entry) => entry.label === `${SAVED_QUESTION_LABEL} *`),
    ).toMatchObject({ action: "fill", derivation: "user_answer" });

    const savedAnswerUses: {
      context: { userId: string; applicationId: string };
      questionTexts: string[];
    }[] = [];
    await createFillStep({ deps: testDeps({ savedAnswerUses }) })(page, prepared.job, prepared);
    expect(savedAnswerUses).toEqual([{ context: prepared.job, questionTexts: [] }]);
  });
});

// ==========================================================================
// TICKET 20576dc: the box whose value must be CHOSEN, never typed.
//
// Nicole's first complete application reached the submit boundary and
// stopped there, because "Current location" held 0 characters after
// ApplyBot typed 7 into it. The cause is not that the widget ignored the
// write -- it is that `.fill()` dispatches `input`, which OPENS the
// widget's flyout, while never dispatching `keydown`, which is what would
// fetch its list; the vendor's blur handler then empties both the visible
// box and the hidden input that actually carries the answer.
//
// So these tests are worth only as much as the fixture's BEHAVIOUR. The
// first one exists to prove the fixture really reproduces the defect --
// against the committed capture (forms/lever.html, every script stripped)
// every other test here would pass while testing nothing.
// ==========================================================================

/**
 * HEADROOM OVER VITEST'S 5s DEFAULT, as a SUITE OPTION.
 *
 * Every test in this block drives the widget the way a person does -- a
 * click, real keystrokes, the widget's own debounce, then a click on a
 * rendered option. Measured: `fills by CHOOSING` runs 3.5-3.9s, and
 * running this file alongside test/applybot-field-inventory.test.ts (two
 * Chromium-heavy files on one machine) pushed it past 5s and failed it,
 * while it passed in isolation and on the re-run. That is the
 * contention-report-not-defect-report shape, and leaving it would hand a
 * future gate a red that means nothing. 30s masks nothing real: the
 * duration is accounted for by ~35 keystrokes at 40ms plus a 120ms
 * debounce plus polling.
 *
 * WRITTEN AS A SUITE OPTION BECAUSE THE OBVIOUS FORM IS A NO-OP, and that
 * was this ticket's own confirmation finding. `vi.setConfig({ testTimeout
 * })` in `beforeAll` does NOTHING here: `@vitest/runner` fixes each test's
 * timeout at COLLECTION (`options?.timeout ?? runner.config.testTimeout`)
 * and `beforeAll` runs after collection, so the config arrives too late
 * and `vi.resetConfig()` restores nothing. Demonstrated by setting it to
 * 10ms and watching a 3,892ms test pass -- a timeout that cannot fail
 * anything is not a timeout. A suite option, like a per-test option, is
 * read at collection and does apply.
 */
describe("a list-backed location box (ticket 20576dc)", { timeout: 30_000 }, () => {
  let browser: Browser;
  let server: FixtureServer;
  let page: Page;

  beforeAll(async () => {
    browser = await chromium.launch({ headless: true });
    server = await startFixtureServer(routeFor);
    page = await browser.newPage();
  }, 60_000);

  afterAll(async () => {
    await browser?.close();
    await server?.close();
  });

  const PAGE = "/location-autocomplete";
  /** One of the fixture geocoder's own invented place names. */
  const CHOSEN = "Fernbrook, North Province, Atlantis";
  /** A query the fixture's geocoder answers with TWO places. */
  const AMBIGUOUS_QUERY = "Fernbrook";
  /** A query it answers with none. */
  const UNKNOWN_QUERY = "Nowhereville";
  /** A name the fixture's geocoder returns TWICE, identically. */
  const DUPLICATED = "Twinned Cityville, Atlantis";
  /** A name that is a strict prefix of another the same query returns. */
  const PREFIX_OF_ANOTHER = "Harlow Point, Atlantis";

  function preferencesWithLocation(location: string): ApplicationPreferences {
    return { ...sentinelPreferences(), currentLocation: location };
  }

  async function open(): Promise<void> {
    await page.goto(`${server.origin}${PAGE}`);
  }

  function planStep(overrides: DepsOverrides) {
    return createPlanStep({
      deps: testDeps(overrides),
      submissionMode: "submit_on_behalf",
      fillCapability: "present",
      userPresence: "present",
    });
  }

  async function planOutcome(overrides: DepsOverrides) {
    await open();
    return await planStep(overrides)(page, fakeJob({ jobUrl: `${server.origin}${PAGE}` }));
  }

  function locationControlOf(prepared: PreparedApplication) {
    const control = prepared.inventory.controls.find((candidate) =>
      candidate.visibleLabel.trim().startsWith("Current location"),
    );
    if (control === undefined) throw new Error("the fixture has no Current location control");
    return control;
  }

  // ---- The fixture itself -------------------------------------------------

  it("FIXTURE GUARD: .fill() then blur leaves the box and its hidden input EMPTY", async () => {
    await open();
    await page.locator("#location-input").fill("Fernbrook");
    // Still there before the blur -- so the clear below is the BLUR's doing
    // and not the write silently failing.
    expect(await page.locator("#location-input").inputValue()).toBe("Fernbrook");

    await page.locator('input[name="phone"]').fill("555");

    expect(await page.locator("#location-input").inputValue()).toBe("");
    expect(await page.locator("#selected-location").inputValue()).toBe("");
  });

  it("FIXTURE GUARD: a value CHOSEN from the list survives the same blur", async () => {
    await open();
    await page.locator("#location-input").pressSequentially(AMBIGUOUS_QUERY, { delay: 20 });
    await page.locator(".dropdown-location").first().click();
    await page.locator('input[name="phone"]').fill("555");

    expect(await page.locator("#location-input").inputValue()).toBe(CHOSEN);
    expect(await page.locator("#selected-location").inputValue()).toContain("Fernbrook");
  });

  // ---- Extraction ---------------------------------------------------------

  it("classifies the widget as a combobox whose options are fetched, and leaves plain inputs alone", async () => {
    await open();
    const context = await readAtsContext(page);
    const { inventory } = await readFieldInventory(page, context.resolution.adapter);

    const location = inventory.controls.find((control) =>
      control.visibleLabel.trim().startsWith("Current location"),
    );
    expect(location?.kind).toBe("combobox");
    expect(location?.optionsAreFetched).toBe(true);

    // THE REGRESSION SURFACE, asserted rather than assumed: the two plain
    // text boxes on the same form, under the same adapter, are untouched.
    const name = inventory.controls.find((control) =>
      control.visibleLabel.trim().startsWith("Full name"),
    );
    expect(name?.kind).toBe("text");
    expect(name?.optionsAreFetched).toBeUndefined();
  });

  // ---- Planning -----------------------------------------------------------

  it("asks, with the widget's own options, instead of typing the stored city", async () => {
    const outcome = await planOutcome({
      preferences: preferencesWithLocation(AMBIGUOUS_QUERY),
    });
    if (outcome.kind !== "fill") throw new Error(`expected a fill outcome, got ${outcome.kind}`);

    const control = locationControlOf(outcome.prepared);
    const entry = outcome.prepared.plan.entries.find(
      (candidate) => candidate.controlId === control.controlId,
    );
    expect(entry?.action).toBe("ask");
    if (entry?.action !== "ask") throw new Error("unreachable");
    expect(entry.question.options.map((option) => option.value)).toEqual([
      CHOSEN,
      "Fernbrook Heights, North Province, Atlantis",
    ]);

    // AND THE PAGE IS LEFT AS IT WAS FOUND -- the whole basis on which
    // Nicole accepted a lookup happening before she answers.
    expect(await page.locator("#location-input").inputValue()).toBe("");
    expect(await page.locator("#selected-location").inputValue()).toBe("");
  });

  it("STILL ASKS when the lookup returns exactly one option", async () => {
    // Nicole, 2027-01-01: "pauses and asks her to pick one". There is no
    // arity at which choosing becomes automatic, and a single result is
    // the case most tempting to auto-accept.
    const outcome = await planOutcome({
      preferences: preferencesWithLocation("Calder"),
    });
    if (outcome.kind !== "fill") throw new Error(`expected a fill outcome, got ${outcome.kind}`);

    const control = locationControlOf(outcome.prepared);
    const entry = outcome.prepared.plan.entries.find(
      (candidate) => candidate.controlId === control.controlId,
    );
    expect(entry?.action).toBe("ask");
    if (entry?.action !== "ask") throw new Error("unreachable");
    expect(entry.question.options).toHaveLength(1);
    expect(entry.question.options[0].value).toBe("Calder Bay, South Province, Atlantis");
  });

  it("asks with NO options when the widget knows no such place", async () => {
    const outcome = await planOutcome({
      preferences: preferencesWithLocation(UNKNOWN_QUERY),
    });
    if (outcome.kind !== "fill") throw new Error(`expected a fill outcome, got ${outcome.kind}`);

    const control = locationControlOf(outcome.prepared);
    const entry = outcome.prepared.plan.entries.find(
      (candidate) => candidate.controlId === control.controlId,
    );
    expect(entry?.action).toBe("ask");
    if (entry?.action !== "ask") throw new Error("unreachable");
    // An empty list is not a choice, so none is offered. The user is asked
    // about a box ApplyBot could not look up, which is the honest shape.
    expect(entry.question.options).toHaveLength(0);
  });

  it("a prep_only job TYPES NOTHING into the widget", async () => {
    await open();
    const outcome = await createPlanStep({
      deps: testDeps({ preferences: preferencesWithLocation(AMBIGUOUS_QUERY) }),
      submissionMode: "prep_only",
      fillCapability: "absent",
      userPresence: "present",
    })(page, fakeJob({ jobUrl: `${server.origin}${PAGE}` }));

    expect(outcome.kind).toBe("prepared-only");
    // The widget writes an INLINE `display` the first time it sees an
    // `input` event, and nothing else on the page ever writes one -- the
    // closed state comes from the stylesheet. So an inline style that is
    // still empty is positive proof that not one character was typed,
    // which a computed style could not distinguish from "typed, then
    // closed again".
    expect(await page.evaluate("document.querySelector('.dropdown-container').style.display")).toBe(
      "",
    );
    expect(await page.locator("#location-input").inputValue()).toBe("");
  });

  // ---- Resuming with her answer -------------------------------------------

  it("turns the option SHE chose into a fill, resolved against this run's own options", async () => {
    const outcome = await planOutcome({
      preferences: preferencesWithLocation(AMBIGUOUS_QUERY),
      priorAnswers: [{ questionText: "Current location ✱", answer: CHOSEN }],
    });
    if (outcome.kind !== "fill") throw new Error(`expected a fill outcome, got ${outcome.kind}`);

    const control = locationControlOf(outcome.prepared);
    const entry = outcome.prepared.plan.entries.find(
      (candidate) => candidate.controlId === control.controlId,
    );
    expect(entry?.action).toBe("fill");
    if (entry?.action !== "fill") throw new Error("unreachable");
    // THE RECORDED VALUE IS THE CANONICAL OPTION TEXT, not her stored city
    // -- which is exactly what the box holds once the option is clicked,
    // and therefore what read-back can compare against unchanged.
    expect(entry.value).toEqual({ kind: "option", option: CHOSEN, optionLabel: CHOSEN });
    expect(entry.derivation).toBe("user_answer");
  });

  it("re-asks rather than guessing when her answer is no longer offered", async () => {
    const outcome = await planOutcome({
      preferences: preferencesWithLocation(AMBIGUOUS_QUERY),
      priorAnswers: [
        { questionText: "Current location ✱", answer: "Someplace That Closed, Atlantis" },
      ],
    });
    if (outcome.kind !== "fill") throw new Error(`expected a fill outcome, got ${outcome.kind}`);

    const control = locationControlOf(outcome.prepared);
    const entry = outcome.prepared.plan.entries.find(
      (candidate) => candidate.controlId === control.controlId,
    );
    expect(entry?.action).toBe("ask");
  });

  // ---- Filling ------------------------------------------------------------

  it("fills by CHOOSING the option, sets the hidden input, and reads back green", async () => {
    const planned = await planOutcome({
      preferences: preferencesWithLocation(AMBIGUOUS_QUERY),
      priorAnswers: [{ questionText: "Current location ✱", answer: CHOSEN }],
    });
    if (planned.kind !== "fill") throw new Error(`expected a fill outcome, got ${planned.kind}`);

    const outcome = await createFillStep({ deps: testDeps() })(
      page,
      planned.prepared.job,
      planned.prepared,
    );

    expect(outcome).toEqual({ kind: "hold" });
    expect(await page.locator("#location-input").inputValue()).toBe(CHOSEN);
    // The hidden input is what the employer actually receives, and nothing
    // but a real selection ever sets it.
    expect(await page.locator("#selected-location").inputValue()).toContain("Fernbrook");
  });

  it("stops rather than submitting behind a box it could not choose for", async () => {
    const planned = await planOutcome({
      preferences: preferencesWithLocation(AMBIGUOUS_QUERY),
      priorAnswers: [{ questionText: "Current location ✱", answer: CHOSEN }],
    });
    if (planned.kind !== "fill") throw new Error(`expected a fill outcome, got ${planned.kind}`);

    // The option is replaced under ApplyBot's feet, exactly as an employer
    // editing their own form would do between the pause and the resume.
    const prepared: PreparedApplication = {
      ...planned.prepared,
      plan: {
        ...planned.prepared.plan,
        entries: planned.prepared.plan.entries.map((entry) =>
          entry.action === "fill" && entry.value.kind === "option"
            ? {
                ...entry,
                value: {
                  kind: "option" as const,
                  option: "Atlantis City, Atlantis",
                  optionLabel: "Atlantis City, Atlantis",
                },
              }
            : entry,
        ),
      },
    };

    const error = await createFillStep({ deps: testDeps() })(page, prepared.job, prepared).catch(
      (err: unknown) => err,
    );

    expect(error).toBeInstanceOf(ControlNotOperableError);
    expect((error as Error).message).toContain("no longer one of this box's suggestions");
    // AND NOTHING WAS LEFT IN THE EMPLOYER'S PAGE.
    expect(await page.locator("#selected-location").inputValue()).toBe("");
  });

  it("refuses a TYPED value on this widget instead of wiping it", async () => {
    const planned = await planOutcome({
      preferences: preferencesWithLocation(AMBIGUOUS_QUERY),
      priorAnswers: [{ questionText: "Current location ✱", answer: CHOSEN }],
    });
    if (planned.kind !== "fill") throw new Error(`expected a fill outcome, got ${planned.kind}`);

    // The shape `fields/plan.ts` can no longer produce for this control --
    // asserted here so that the refusal lives where the damage would be.
    const prepared: PreparedApplication = {
      ...planned.prepared,
      plan: {
        ...planned.prepared.plan,
        entries: planned.prepared.plan.entries.map((entry) =>
          entry.action === "fill" && entry.value.kind === "option"
            ? { ...entry, value: { kind: "text" as const, text: "Fernbrook" } }
            : entry,
        ),
      },
    };

    const error = await createFillStep({ deps: testDeps() })(page, prepared.job, prepared).catch(
      (err: unknown) => err,
    );

    expect(error).toBeInstanceOf(ControlNotOperableError);
    expect((error as Error).message).toContain("only accepts one of its own suggestions");
    expect(await page.locator("#location-input").inputValue()).toBe("");
  });

  // ---- Never guessing, in the three shapes a mutation battery found ------
  //
  // Each of these three was a SURVIVING MUTANT before it was written: the
  // suite passed with the guard removed. They are all in the same place --
  // the decision about which option, which is the one decision Nicole
  // reserved entirely to herself -- so a silent hole there is the most
  // expensive kind this ticket could leave behind.

  it("refuses two IDENTICAL suggestions rather than clicking whichever came first", async () => {
    const planned = await planOutcome({
      preferences: preferencesWithLocation("Twinned"),
      priorAnswers: [{ questionText: "Current location ✱", answer: DUPLICATED }],
    });
    if (planned.kind !== "fill") throw new Error(`expected a fill outcome, got ${planned.kind}`);

    const error = await createFillStep({ deps: testDeps() })(
      page,
      planned.prepared.job,
      planned.prepared,
    ).catch((err: unknown) => err);

    expect(error).toBeInstanceOf(ControlNotOperableError);
    expect((error as Error).message).toContain("more than once");
    // AND NOTHING WAS PUT IN THE PAGE. A wrong city reaching a real
    // employer under her name is the one outcome worse than failing.
    expect(await page.locator("#selected-location").inputValue()).toBe("");
  });

  it("offers a duplicated suggestion only ONCE on the card", async () => {
    // The other half of the same problem: the user must not be shown the
    // same choice twice and left to wonder which is which.
    const outcome = await planOutcome({ preferences: preferencesWithLocation("Twinned") });
    if (outcome.kind !== "fill") throw new Error(`expected a fill outcome, got ${outcome.kind}`);

    const control = locationControlOf(outcome.prepared);
    const entry = outcome.prepared.plan.entries.find(
      (candidate) => candidate.controlId === control.controlId,
    );
    if (entry?.action !== "ask") throw new Error("expected an ask");
    expect(entry.question.options.map((option) => option.value)).toEqual([DUPLICATED]);
  });

  it("matches a suggestion EXACTLY, so a longer one that contains it is not a rival", async () => {
    // "Harlow Point, Atlantis" is a strict prefix of "Harlow Point,
    // Atlantis (Metro)". Under substring matching both match and the
    // choice becomes ambiguous; under exact matching hers wins outright.
    // This test therefore fails in BOTH directions: loosen the match and
    // it throws, break the click and it never fills.
    const planned = await planOutcome({
      preferences: preferencesWithLocation("Harlow"),
      priorAnswers: [{ questionText: "Current location ✱", answer: PREFIX_OF_ANOTHER }],
    });
    if (planned.kind !== "fill") throw new Error(`expected a fill outcome, got ${planned.kind}`);

    const outcome = await createFillStep({ deps: testDeps() })(
      page,
      planned.prepared.job,
      planned.prepared,
    );

    expect(outcome).toEqual({ kind: "hold" });
    expect(await page.locator("#location-input").inputValue()).toBe(PREFIX_OF_ANOTHER);
  });

  it("refuses a form with TWO list-backed boxes instead of offering one's options as the other's", async () => {
    await page.goto(`${server.origin}/two-location-boxes`);
    const error = await createPlanStep({
      deps: testDeps({ preferences: preferencesWithLocation(AMBIGUOUS_QUERY) }),
      submissionMode: "submit_on_behalf",
      fillCapability: "present",
      userPresence: "present",
    })(page, fakeJob({ jobUrl: `${server.origin}/two-location-boxes` })).catch(
      (err: unknown) => err,
    );

    expect(error).toBeInstanceOf(ControlNotOperableError);
    expect((error as Error).message).toContain("cannot tell their options apart");
    // Refused BEFORE typing: neither box was touched.
    expect(await page.locator("#location-input").inputValue()).toBe("");
    expect(await page.locator("#office-input").inputValue()).toBe("");
  });

  it("TYPES NOTHING when a bot check is already on screen, so the pause's own sentence stays true", async () => {
    /**
     * F1 OF THIS TICKET'S `fable` REVIEW, and it is the copy rule's exact
     * shape rather than a missing guard in the abstract.
     *
     * `plan` reads the challenge first but pauses on it LAST -- after the
     * plan is recorded, because §6.8 wants the plan recorded alongside
     * every pause. The lookup sat between those two points and
     * `permissionFor` knows nothing about challenges, so on a Lever form
     * with a visible hCaptcha ApplyBot typed a location query and then
     * told the user, in the job's own `error` column, that it "stopped
     * without typing anything into it".
     *
     * The assertion is therefore in two halves and BOTH are the point: the
     * page was not typed into, AND the sentence the user reads is true of
     * what happened.
     */
    await page.goto(`${server.origin}/location-with-visible-captcha`);
    const outcome = await planStep({
      preferences: preferencesWithLocation(AMBIGUOUS_QUERY),
    })(page, fakeJob({ jobUrl: `${server.origin}/location-with-visible-captcha` }));

    expect(outcome.kind).toBe("pause");
    if (outcome.kind !== "pause") throw new Error("unreachable");
    expect(outcome.summary).toContain("stopped without typing anything into it");

    // The widget sets an INLINE display the first time it sees an `input`
    // event and nothing else on the page ever writes one, so an empty
    // inline style is positive proof that not one character was typed --
    // which a computed style could not distinguish from "typed, then
    // closed again by the blur". This is the exact reading that caught the
    // defect.
    expect(await page.evaluate("document.querySelector('.dropdown-container').style.display")).toBe(
      "",
    );
    expect(await page.locator("#location-input").inputValue()).toBe("");
    expect(await page.locator("#selected-location").inputValue()).toBe("");
  });

  it("stops the job when the widget never answers, rather than calling it 'no such place'", async () => {
    /**
     * F2 OF THIS TICKET'S `fable` REVIEW. `waitForList` used to return
     * `no_results` on timeout while its own comment said a timeout stops
     * the job -- so a geocoder slower than the deadline became, on a
     * first run, a question with no answers in it and, on a resume, "the
     * answer you chose is no longer one of this box's suggestions": a
     * false statement about HER data, caused by a slow network.
     *
     * Slow by construction: this page's widget opens its flyout and
     * never populates it, and renders no "no results" marker either, so
     * the wait can only end at the deadline. That is why this test pays
     * the full FETCHED_OPTIONS_TIMEOUT_MS and needs its own timeout --
     * the alternative is a seam that exists only for the test.
     */
    await page.goto(`${server.origin}/silent-location-widget`);
    const error = await planStep({
      preferences: preferencesWithLocation(AMBIGUOUS_QUERY),
    })(page, fakeJob({ jobUrl: `${server.origin}/silent-location-widget` })).catch(
      (err: unknown) => err,
    );

    expect(error).toBeInstanceOf(ControlNotOperableError);
    expect((error as Error).message).toContain("did not offer any suggestions in time");
    // AND IT SAYS NOTHING ABOUT HER ANSWER, which is the whole point:
    // nothing was learned about the place she stored.
    expect((error as Error).message).not.toContain("no longer one of this box's suggestions");
    // The query is still not left sitting in the employer's form.
    expect(await page.locator("#location-input").inputValue()).toBe("");
  }, 40_000);

  it("READ-BACK IS UNCHANGED: typing into this widget still fails the job, exactly as it did for Nicole", async () => {
    // THE ORIGINAL DEFECT, REPRODUCED THROUGH THE REAL CODE PATH. The
    // control is stripped of `optionsAreFetched`, which is precisely the
    // state of the world before this ticket: the widget looks like an
    // ordinary text box, `applyValue` types into it with `.fill()`, the
    // next control's write blurs it, and the vendor empties it.
    //
    // This is the guarantee that stopped a wrong application from going
    // out, so it is asserted rather than assumed -- and asserted on the
    // SAME widget, not on a convenient stand-in.
    await open();
    const prepared = await prepare(page, {
      preferences: preferencesWithLocation(AMBIGUOUS_QUERY),
    });
    const location = locationControlOf(prepared);
    const phone = prepared.inventory.controls.find((control) =>
      control.visibleLabel.trim().startsWith("Phone"),
    );
    if (phone === undefined) throw new Error("the fixture has no Phone control");

    const asPlainTextBox: PreparedApplication = {
      ...prepared,
      inventory: {
        ...prepared.inventory,
        controls: prepared.inventory.controls.map((control) =>
          control.controlId === location.controlId
            ? { ...control, optionsAreFetched: undefined }
            : control,
        ),
      },
      plan: {
        ...prepared.plan,
        questions: [],
        entries: [
          {
            action: "fill",
            controlId: location.controlId,
            preferenceKey: "currentLocation",
            value: { kind: "text", text: AMBIGUOUS_QUERY },
            derivation: "stored",
            polarity: "direct",
            label: location.visibleLabel,
          },
          // The write that blurs the location box, which is what makes
          // the vendor clear it. Nicole's job had twenty-five of these.
          {
            action: "fill",
            controlId: phone.controlId,
            preferenceKey: "phone",
            value: { kind: "text", text: "555-0100" },
            derivation: "stored",
            polarity: "direct",
            label: phone.visibleLabel,
          },
        ],
      },
    };

    const error = await createFillStep({ deps: testDeps() })(
      page,
      asPlainTextBox.job,
      asPlainTextBox,
    ).catch((err: unknown) => err);

    expect(error).toBeInstanceOf(ReadBackMismatchError);
    // Her job's own sentence, character for character in shape.
    expect((error as Error).message).toContain(
      `the box holds 0 character(s) and ApplyBot typed ${AMBIGUOUS_QUERY.length}`,
    );
  });
});
