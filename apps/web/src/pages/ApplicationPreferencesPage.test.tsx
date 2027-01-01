import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type {
  ApplicationPreferences,
  ApplicationPreferencesResponse,
  VoluntaryDisclosures,
} from "@friendly-job-finder/shared";
import {
  DISABILITY_STATUS_OPTIONS,
  GENDER_OPTIONS,
  PRONOUN_OPTIONS,
  RACE_OPTIONS,
  VETERAN_STATUS_OPTIONS,
} from "@friendly-job-finder/shared";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import ApplicationPreferencesPage from "./ApplicationPreferencesPage.tsx";

const PREFS_URL = "/api/application-preferences";
const DISCLOSURES_URL = "/api/application-preferences/voluntary-disclosures";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

/** The API's own defaults for a user who has never saved (routes.ts DEFAULT_APPLICATION_PREFERENCES). */
const DEFAULTS: ApplicationPreferences = {
  firstName: null,
  middleName: null,
  lastName: null,
  email: null,
  phone: null,
  city: null,
  linkedinUrl: null,
  githubUrl: null,
  authorizedToWorkInUs: null,
  requiresSponsorship: null,
  usCitizen: null,
  canStartImmediately: null,
  currentLocation: null,
  willingToRelocate: null,
  officeDaysOk: null,
  maxTravelPercent: null,
  salaryAsk: null,
  fixedSalaryAskUsd: null,
  minAnnualSalaryUsd: null,
  optInNewsletters: false,
  optInJobAlerts: false,
  optInSms: false,
  optInWhatsapp: false,
  hasOutsideBusiness: null,
  hasNonCompete: null,
  hasGovernmentTiesOrConflicts: null,
  backgroundCheckConsent: false,
  yearsOfExperience: null,
  skillRatings: {},
  aiToolsUsed: [],
  howDidYouHearAboutUs: null,
  resumeUploadConsent: false,
  resumeChoiceConsent: false,
  submissionMode: "prep_only",
};

/** Every field answered, with values different from DEFAULTS. */
const FULL: ApplicationPreferences = {
  firstName: "Nicole",
  middleName: "Q",
  lastName: "Example",
  email: "nicole@example.com",
  phone: "555-0100",
  city: "Portland, OR",
  linkedinUrl: "https://www.linkedin.com/in/example",
  githubUrl: "https://github.com/example",
  authorizedToWorkInUs: true,
  requiresSponsorship: false,
  usCitizen: true,
  canStartImmediately: true,
  currentLocation: "Portland, OR",
  willingToRelocate: false,
  officeDaysOk: true,
  maxTravelPercent: 40,
  salaryAsk: "fixed_amount",
  fixedSalaryAskUsd: 140000,
  minAnnualSalaryUsd: 100000,
  optInNewsletters: true,
  optInJobAlerts: true,
  optInSms: true,
  optInWhatsapp: true,
  hasOutsideBusiness: false,
  hasNonCompete: false,
  hasGovernmentTiesOrConflicts: false,
  backgroundCheckConsent: true,
  yearsOfExperience: 12,
  skillRatings: { Python: 7 },
  aiToolsUsed: ["Claude"],
  howDidYouHearAboutUs: "A friend",
  resumeUploadConsent: true,
  resumeChoiceConsent: true,
  submissionMode: "submit_on_behalf",
};

const NO_DISCLOSURES: VoluntaryDisclosures = {
  race: null,
  gender: null,
  veteranStatus: null,
  disabilityStatus: null,
  pronouns: null,
};

type Handler = (init: RequestInit | undefined) => Response | Promise<Response>;

/**
 * A faithful stand-in for the five application-preferences routes, keyed
 * by method + URL. By default it behaves like the real API: GETs answer
 * the stored state, PUTs store and echo the body (with `configured: true`
 * for the main resource), DELETE clears the disclosures and answers 204.
 * Individual routes can be overridden to fail.
 */
function stubApi(
  options: {
    prefs?: ApplicationPreferences;
    configured?: boolean;
    disclosures?: VoluntaryDisclosures;
    overrides?: Partial<Record<string, Handler>>;
  } = {},
) {
  const state = {
    prefs: options.prefs ?? DEFAULTS,
    configured: options.configured ?? false,
    disclosures: options.disclosures ?? NO_DISCLOSURES,
  };
  const routes: Record<string, Handler> = {
    [`GET ${PREFS_URL}`]: () => jsonResponse({ ...state.prefs, configured: state.configured }),
    [`PUT ${PREFS_URL}`]: (init) => {
      state.prefs = JSON.parse(init?.body as string);
      state.configured = true;
      return jsonResponse({ ...state.prefs, configured: true });
    },
    [`GET ${DISCLOSURES_URL}`]: () => jsonResponse(state.disclosures),
    [`PUT ${DISCLOSURES_URL}`]: (init) => {
      state.disclosures = JSON.parse(init?.body as string);
      return jsonResponse(state.disclosures);
    },
    [`DELETE ${DISCLOSURES_URL}`]: () => {
      state.disclosures = NO_DISCLOSURES;
      return new Response(null, { status: 204 });
    },
    ...options.overrides,
  };
  const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
    const handler = routes[`${init?.method ?? "GET"} ${url}`];
    if (handler === undefined) throw new Error(`unexpected ${init?.method ?? "GET"} ${url}`);
    return handler(init);
  });
  vi.stubGlobal("fetch", fetchMock);

  return {
    state,
    fetchMock,
    /** The calls made with the given method to the given URL, in order. */
    calls(method: string, url: string): RequestInit[] {
      return fetchMock.mock.calls
        .filter(([u, init]) => u === url && (init?.method ?? "GET") === method)
        .map(([, init]) => init as RequestInit);
    },
    /** Replace one route's behaviour mid-test. */
    override(key: string, handler: Handler) {
      routes[key] = handler;
    },
  };
}

async function renderReady() {
  render(<ApplicationPreferencesPage />);
  await waitFor(() => {
    expect(screen.getByTestId("save-application-preferences-button")).toBeInTheDocument();
  });
}

function clickSave() {
  fireEvent.click(screen.getByTestId("save-application-preferences-button"));
}

function setText(testId: string, value: string) {
  fireEvent.change(screen.getByTestId(testId), { target: { value } });
}

function status(): HTMLElement {
  return screen.getByTestId("save-application-preferences-status");
}

const DISCLOSURE_GROUPS = [
  ["race", RACE_OPTIONS],
  ["gender", GENDER_OPTIONS],
  ["veteranStatus", VETERAN_STATUS_OPTIONS],
  ["disabilityStatus", DISABILITY_STATUS_OPTIONS],
  ["pronouns", PRONOUN_OPTIONS],
] as const;

describe("ApplicationPreferencesPage", () => {
  beforeEach(() => {
    window.history.pushState({}, "", "/application-preferences");
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    window.history.pushState({}, "", "/");
  });

  describe("loading", () => {
    it.each([PREFS_URL, DISCLOSURES_URL])(
      "redirects to the splash page (replace) when %s answers 401",
      async (url) => {
        stubApi({
          overrides: {
            [`GET ${url}`]: () => jsonResponse({ error: "unauthenticated" }, 401),
          },
        });
        const replaceSpy = vi.spyOn(window.history, "replaceState");
        const pushSpy = vi.spyOn(window.history, "pushState");

        render(<ApplicationPreferencesPage />);

        await waitFor(() => {
          expect(window.location.pathname).toBe("/");
        });
        expect(replaceSpy).toHaveBeenCalled();
        expect(pushSpy).not.toHaveBeenCalled();
        expect(screen.queryByTestId("save-application-preferences-button")).not.toBeInTheDocument();
        replaceSpy.mockRestore();
        pushSpy.mockRestore();
      },
    );

    it("shows an error, not a blank form, when only the disclosures GET fails", async () => {
      stubApi({
        overrides: { [`GET ${DISCLOSURES_URL}`]: () => new Response(null, { status: 500 }) },
      });

      render(<ApplicationPreferencesPage />);

      await waitFor(() => {
        expect(screen.getByTestId("application-preferences-error")).toBeInTheDocument();
      });
      expect(screen.getByTestId("application-preferences-error").textContent).toBe(
        "Something went wrong loading your ApplyBot preferences. Mind trying again?",
      );
      expect(screen.queryByTestId("race-group")).not.toBeInTheDocument();
    });

    it("shows the exact loading text while the initial fetches are still pending", () => {
      // Never resolves: the page stays in its loading state for the whole test.
      vi.stubGlobal(
        "fetch",
        vi.fn(() => new Promise<Response>(() => {})),
      );

      render(<ApplicationPreferencesPage />);

      const loading = screen.getByText("Loading your ApplyBot preferences...");
      expect(loading.textContent).toBe("Loading your ApplyBot preferences...");
      expect(screen.queryByTestId("save-application-preferences-button")).not.toBeInTheDocument();
    });

    it("labels the save button 'Save ApplyBot preferences', and 'Saving...' while a save is in flight", async () => {
      stubApi();
      await renderReady();
      expect(screen.getByTestId("save-application-preferences-button").textContent).toBe(
        "Save ApplyBot preferences",
      );

      // Hold the main PUT open so the in-flight label is observable.
      stubApi({
        overrides: { [`PUT ${PREFS_URL}`]: () => new Promise<Response>(() => {}) },
      });
      clickSave();

      expect(screen.getByTestId("save-application-preferences-button").textContent).toBe(
        "Saving...",
      );
    });

    it("has a 'Back to dashboard' link like PreferencesPage", async () => {
      stubApi();
      await renderReady();
      expect(screen.getByTestId("back-to-dashboard-link")).toHaveAttribute("href", "/");
    });

    // ======================================================================
    // THE DISCLOSURE, REWRITTEN BY TICKET `fbf4c11` (2026-12-30).
    //
    // What this test asserted until then was that the page said "Right now,
    // ApplyBot never submits an application for you, whichever option you
    // pick above" and "it does not type anything into the page". Nicole
    // reversed the prepare-only posture on 2026-12-27 -- "I know it's a
    // little risky, but I still want them to apply and fill stuff out for
    // me ... if they've selected that I want it to submit, I'm hoping that
    // it could still submit" -- so both sentences became false and are now
    // BANNED rather than required (see the tripwire below this block).
    //
    // WHY THE SHAPE OF THIS TEST CHANGED TOO. The old version asserted the
    // SAME copy for both modes, because the copy was unconditional. The
    // replacement is unconditional in a different way: it describes what
    // each mode does, so the same text is correct whichever mode is
    // stored -- which is the property that keeps it from going stale when
    // Nicole flips the control, and she has said she will flip it ("I am
    // going to test both ways").
    // ======================================================================
    it.each(["prep_only", "submit_on_behalf"] as const)(
      "says what each mode does, and names the risk Nicole accepted, with submissionMode=%s",
      async (submissionMode) => {
        stubApi({ prefs: { ...DEFAULTS, submissionMode } });
        await renderReady();

        const disclosure = screen.getByTestId("submission-mode-disclosure");
        const text = disclosure.textContent ?? "";

        // 1. THE SETTING IS THE BEHAVIOUR, both halves named on screen.
        expect(text).toContain("What you pick above is what ApplyBot does.");
        // REWRITTEN BY TICKET 35b79cd, AND THE OLD WORDING IS NOW IN
        // RETIRED_CLAIMS. It read "types your answers into the real form,
        // attaches your resume and presses Submit for you", which was exactly
        // true until `fill` started holding the page open for the user to
        // press Submit instead. Both halves of the new behaviour are pinned:
        // ApplyBot still types and attaches (so "it types nothing" can never
        // come back for this mode), and the page is then HELD for her.
        expect(text).toContain(
          "types your answers into the real form, attaches your resume and then holds that page open",
        );
        expect(text).toContain("press Submit");
        expect(text).toContain("The last press is yours, on a page you can see.");
        expect(text).toContain(
          "writes down every answer it would have given plus every question it couldn't answer",
        );
        expect(text).toContain("types nothing into the page at all");
        expect(text).toContain("you apply yourself, in your own browser");

        // 2. THE RISK SHE ACCEPTED, in terms a user can act on, drawn from
        // 4d41276's own wording. §2.2 measured three ATSes, not every job
        // site, so the copy must not overstate what was actually checked --
        // "every job site we've checked" is the honest form and is kept
        // verbatim from the old disclosure.
        expect(text).toContain("job site we've checked");
        expect(text).toContain("runs a check for automated traffic");
        expect(text).toContain("no way to know in advance whether a given visit will get flagged");
        expect(text).toContain(
          "a real employer may treat that application differently from everyone else's",
        );
        // Neither hidden nor inflated into a warning that contradicts her
        // choice: it is presented as a trade she is making, with the other
        // option named.
        expect(text).toContain("That is the trade you are making");

        // 2a. THE SUBMIT-TIME CHECK, AND ITS HEDGE, PINNED TOGETHER (ticket
        // 35b79cd, and the hedge is a REVIEW FIX). The first version of
        // this sentence claimed that her pressing Submit was "the only way
        // past" those checks and that "nothing reached the employer at all"
        // when ApplyBot pressed. Both were arguments for the feature rather
        // than things anyone has measured: §5.4 forbids inferring
        // non-delivery from an absent confirmation in terms ("nothing may
        // be inferred from the absence of evidence in either direction"),
        // and whether a human press in THIS browser clears a bot check is
        // the one thing this ticket's own code comments record as unknown.
        //
        // So what is pinned is the measurement and the hedge, and the hedge
        // is the half that erodes: a later copy-edit that tidies away "not
        // something we know yet" turns a careful sentence back into a
        // promise about somebody else's anti-fraud system.
        expect(text).toContain("on three applications to three different employers");
        expect(text).toContain("no confirmation ever came back");
        expect(text).toContain("is not something we know yet");
        expect(text).not.toContain("nothing reached the employer");
        expect(text).not.toContain("the only way past");

        // 3. THE LIMITS THAT ARE STILL TRUE AND STILL MATTER (§7.4's
        // attestation, §6.3's visible CAPTCHA, §6.4's USAJOBS login wall,
        // and the write-once submit boundary from migration
        // 1798700000000).
        expect(text).toContain('It will never tick "I have read and agree"');

        // 3a-pre. PINNED BY `3d38caf`'s `opus` review, after this page's own
        // "hands you that last click" (paired with the fill-and-submit
        // sentence two paragraphs up, which ticket 35b79cd has since
        // rewritten -- see above) read as "does everything else and hands it
        // to you finished" -- which is false on a posting with a required
        // attestation, because `fill.ts` step 6 pauses before anything is
        // typed. The replacement says plainly that nothing gets typed or
        // attached on such a posting, and that the user finishes the WHOLE
        // thing themselves -- the same claim §7.4 makes about the code.
        //
        // REWORDED BY `20576dc`, and the old wording is now in
        // RETIRED_CLAIMS. "Before typing or attaching anything" became
        // false when `plan` was allowed to type a lookup query into a
        // list-backed location box before any pause is reached. What is
        // still exactly true is that the attestation stop happens before
        // any ANSWER of hers is filled in, so that is what this asserts --
        // narrowed to the surviving claim rather than deleted, which would
        // have retired the pin along with the sentence.
        expect(text).toContain("without filling in any of your answers");
        expect(text).toContain("you finish that whole application yourself, in your own browser");

        // 3a-pre-ii. THE LOOKUP'S OWN DISCLOSURE (`20576dc`). The sentence
        // above is only honest while this one stands next to it: ApplyBot
        // does type into one box before she answers, and she is told so,
        // told it never chooses for her, and told it does not happen at
        // all under prep_only.
        expect(text).toContain("types your saved location into it as a search");
        expect(text).toContain("It never picks one for you, even when there is only one");

        // 3a. THE ONE EXCEPTION, AND ITS THREE CONDITIONS -- pinned because
        // the sentence above over-claimed until the `fable` review of
        // `fbf4c11` caught it, and because a denylist cannot express "the
        // general rule is only true when the exception is stated next to
        // it". These positive assertions ARE that pin: drop the exception
        // clause and the over-claim is restored silently, and this fails.
        //
        // Read against `apps/api/src/applybot/fields/plan.ts:489-509` and
        // `fields/vocabulary.ts:274-286`, not against a paraphrase. All
        // three conditions must reach the user:
        //   (i)   the box asks ONLY about a background check -- bundling is
        //         checked FIRST (`consentBoxIsBundled`), so a stored `true`
        //         cannot unlock a bundled box;
        //   (ii)  the user already answered YES to the preference, which is
        //         the "I consent to background checks" checkbox on this
        //         same page; `false` or unset is an `ask`
        //         (`consent_not_given`) -- never auto-true, never
        //         auto-false;
        //   (iii) everything else where the user confirms something is
        //         still handed back.
        expect(text).toContain("exactly one exception");
        expect(text).toContain("asks only whether you consent to a background check");
        expect(text).toContain('already ticked "I consent to background checks"');
        // The bundling vocabulary, named so the user can recognise the box
        // that will NOT be ticked for them.
        expect(text).toContain("a drug screen, a credit check, contacting your current employer");
        expect(text).toContain("your references");
        // Condition (ii)'s unanswered half, which is an ask and not a "no".
        expect(text).toContain("left that question unanswered");

        expect(text).toContain('stops if a "prove you\'re human" check appears');
        expect(text).toContain("won't act on USAJOBS at all");
        // REWORDED BY TICKET 35b79cd: "it presses Submit at most once"
        // named the wrong presser once the user became the one pressing.
        // The GUARANTEE is unchanged and is the one that matters most on
        // this page -- the write-once `submit_attempted_at` trigger means at
        // most one attempt per application, ever, whoever asks for it.
        expect(text).toContain("Submit is pressed at most once per application, ever");
      },
    );

    // ======================================================================
    // THE RETIRED CLAIMS THEMSELVES, shared between the source-text
    // tripwire below and the rendered-text tripwire that follows it
    // (ticket `5268e2f`) -- one list, so the two mechanisms are provably
    // banning the same sentences rather than two lists that can drift
    // apart.
    //
    // NOTE WHAT IS *NOT* BANNED: "types nothing into the page at all" and
    // "nothing is ever typed into the page" are in the new copy and are
    // TRUE -- of `prep_only`, which is a mode a user can still choose and
    // which Nicole intends to test. The falsehood is the UNCONDITIONAL
    // claim, so the needles below are unconditional sentences, not the word
    // "type".
    //
    // TWO HAZARDS AN `opus` REVIEW FOUND IN THIS ARRAY ITSELF, both fixed
    // below rather than left for the next edit to rediscover:
    //
    // HAZARD A -- AN EMPTY (OR SHRUNK) LIST SILENTLY DISARMS BOTH TESTS.
    // Neither loop below asserts the needle population is non-empty, the
    // same gap the source scan's OWN file-population guard
    // (`expect(files.length).toBeGreaterThan(20)`, a few lines down) exists
    // to close for files. Measured: emptying this array to `[]` -- or
    // emptying it AND shipping a retired sentence verbatim in plain JSX --
    // both leave the suite at 55/55 green. One bad edit to this list used to
    // disarm one test; sharing it means one bad edit now disarms two. Fixed
    // by asserting this array's own length in both tests below.
    //
    // HAZARD B -- AN ENTRY MUST ALREADY BE IN ITS OWN NORMALISED FORM, AND
    // NOTHING SAID SO. Both readers normalise the HAYSTACK (the scanned
    // text) but neither normalises the NEEDLE (an entry of this array), so
    // if the person editing this list pastes a retired sentence from the
    // same chat or document the copy itself came from, the needle can carry
    // a curly apostrophe or doubled whitespace that the live copy does NOT
    // have in that exact form -- and then the needle never matches anything,
    // in EITHER test, which is silent and looks identical to "nothing to
    // find." Measured: a needle written `won’t submit` (curly
    // apostrophe) against copy containing the same curly apostrophe is dead
    // in both readers (exit 0, no failure) even though the straight-quote
    // form of the exact same sentence (`won't submit`) is correctly killed.
    // Likewise a needle with a doubled space against single-spaced copy.
    // THE CONSTRAINT: every entry here must already be ASCII-apostrophe,
    // single-spaced, straight-quoted, and free of invisible Unicode "Cf"
    // characters -- i.e. already equal to its own fold under `pasteFold`
    // below. `pasteFold` is the UNION of every reader's normalisation, NOT
    // their common subset: a needle has to survive EVERY reader's fold to
    // stay matchable, so `pasteFold` must apply every step ANY reader
    // applies, including a step only one reader happens to use (the
    // rendered-text reader strips `\p{Cf}`; the source-text reader does
    // not). Taking the subset instead of the union is exactly how a needle
    // carrying a pasted invisible character used to pass this file's own
    // self-check while being dead in both scanners -- see the self-check
    // test immediately below this array, which now guards against that.
    // `pasteFold` is NOT a third reader and must not be used to mutate an
    // entry at scan time -- it exists only so this file can assert the
    // constraint against itself.
    // ======================================================================
    const RETIRED_CLAIMS = [
      "never submits an application for you",
      "ApplyBot doesn't do it",
      "it does not type anything into the page",
      "never types anything into a page",
      "ApplyBot never submits",
      "does not submit anything to anyone",
      // Added by `3d38caf`'s `opus` review: paired with the fill-and-submit
      // paragraph above it on this same page, "hands you that last click"
      // reads as "did everything else, one click left" -- false on a
      // posting with a required attestation, where nothing is typed or
      // attached at all (see fill.ts step 6, and §7.4's correction).
      "hands you that last click",
      // Added by ticket `20576dc`. This described the ATTESTATION stop as
      // happening "before typing or attaching anything", which was true
      // until `plan` was allowed to type a lookup query into a list-backed
      // location box before any pause is reached. The stop itself is
      // unchanged -- no ANSWER is filled in -- so the replacement sentence
      // says that instead, and the lookup has a disclosure of its own.
      "before typing or attaching anything",
      // Added by `a4fd1a7`'s `opus` review (F3): the needs-input card's
      // attestation notice used to hedge ("doesn't tick") because Nicole's
      // never-attest position was open. She settled it 2026-12-31 -- it
      // never attests -- and the notice strengthened to "will never tick"
      // to match this page's own pinned "It will never tick 'I have read
      // and agree'..." sentence a few lines above. The hedge was chosen
      // SPECIFICALLY to describe a build state while her answer was
      // pending; its silent return would read as though that answer were
      // open again, on the single most-pinned surface in the app. Proven
      // necessary by measurement, not by argument: planting this sentence
      // back as visible JSX immediately above the "will never tick" line
      // left 137/137 green before this needle was added.
      "ApplyBot doesn't tick a box that certifies something on your behalf",
      // ------------------------------------------------------------------
      // ADDED BY TICKET 35b79cd (step 3 of epic 389767f) -- four sentences
      // that were exactly true until a human became the one pressing
      // Submit, and are now false.
      //
      // TWO OF THEM ARE THIS PAGE'S OWN, and they are here for the reason
      // the whole list exists: they described the behaviour faithfully and
      // one change of caller made them lies. `fill` now holds the filled
      // page open and submits only when the user presses Submit, so
      // ApplyBot does not press it for them, and the option cannot be
      // labelled as though it did -- CLAUDE.md's rule 1, which exists
      // because an option labelled "Prepare, don't submit" meant something
      // else and Nicole decided against it believing she had decided for it.
      "attaches your resume and presses Submit for you",
      "Submit the application on my behalf",
      // AND TWO FROM THE HELD-SESSION PANEL
      // (../components/dashboard/ApplyBotHeldSessionView.tsx), which is why
      // this list is scanned over every shipped file under `apps/web/src`
      // and not only over this page. Step 2 shipped the panel saying, in
      // those words, that it was watch-only and that she could not type or
      // click in it -- and said in its own header that step 3 "MUST CHANGE
      // THAT SENTENCE IN THE SAME COMMIT THAT MAKES IT FALSE". This is that
      // commit. What replaced it is narrower and still true: Submit is the
      // only thing that view can press, and she still cannot type into the
      // page.
      "Watch only for now",
      "you can't type or click in it yet",
    ];

    /** The paste-safety fold: HAZARD B above, not a third reader. */
    const pasteFold = (s: string): string =>
      s
        // First step, deliberately: strips exactly what the rendered-text
        // reader's own `\p{Cf}` strip removes from the haystack, so a
        // needle carrying a pasted invisible character (e.g. U+200B) does
        // not read as "already paste-safe" while still being dead in both
        // scanners.
        .replace(/\p{Cf}/gu, "")
        .replace(/[\u2018\u2019]/g, "'")
        .replace(/[\u201c\u201d]/g, '"')
        .replace(/\s+/g, " ")
        .trim();

    /**
     * The text a user could read, approximately: `{/* ... *\/}` JSX comment
     * blocks dropped, `//`/`/*`/`*`-prefixed LINES dropped, JSX whitespace
     * tokens and curly quotes folded to their plain equivalents, then all
     * whitespace collapsed. Shared by the source-text scan below and by
     * this file's own fold-verification tests, so there is exactly one
     * implementation of this text transform in the file, not a second copy
     * a future edit can let drift from the first.
     *
     * EVERY STEP EARNS ITS PLACE. Step 1 is ticket `ad53cb9`; steps 3 and 4
     * were added by the `fable` review of `fbf4c11`, which defeated the
     * first version of this scanner with two mutants that a human would
     * never notice; steps 2 and 5 predate both and are unchanged:
     *
     * 1. `{/* ... *\/}` JSX COMMENT BLOCKS DROPPED (ticket `ad53cb9`, see
     *    below for why this is its own step and cannot just be folded into
     *    step 2's line filter).
     * 2. COMMENT LINES DROPPED. Comments are not user-facing, and this
     *    file's own module comment QUOTES the retired claims in order to
     *    explain them -- a raw scan would flag that and teach the next
     *    author to stop writing the explanation.
     * 3. `{" "}` FOLDED TO A SPACE (review mutant M7b). JSX's whitespace
     *    token is how Biome preserves a space at a line break, so a
     *    REFORMAT alone can turn `ApplyBot never submits` into
     *    `ApplyBot never{" "}submits` and silently defeat the needle. No
     *    author action required; the formatter does it.
     * 4. CURLY QUOTES FOLDED (review mutant M8). A sentence pasted from
     *    a document or a chat arrives with U+2019 instead of `'`, so
     *    `doesn’t` never matches a needle written `doesn't`. This is the
     *    likeliest of the two to happen by accident, because the copy
     *    here is exactly the kind of text that gets drafted elsewhere
     *    and pasted in.
     * 5. WHITESPACE COLLAPSED. The old claim lived on one JSX line, and
     *    a reformat that split it across two would defeat an
     *    un-normalised search.
     *
     * Step 1 was inserted at the front of what used to be a 1-4 list (now
     * 2-5) -- it has to run BEFORE the line filter in step 2, not after: a
     * `{/* ... *\/}` block's body lines start with neither `//` nor `*`, so
     * step 2 cannot see them as comment lines at all, and folding step 1
     * into step 2 as "just another line pattern" would require recognising
     * multi-line state across lines, which a per-line filter cannot do.
     * Matching across the whole file and removing it as one unit before the
     * file is ever split into lines sidesteps that entirely.
     *
     * STEP 1'S REGEX, AND WHAT IT ACTUALLY GUARANTEES -- corrected by an
     * `opus` review of `56b3c138`, which measured the first version's claim
     * false rather than reasoning about it. That version used a bare
     * non-greedy body, `\{\s*\/\*[\s\S]*?\*\/\s*\}`, and its own comment
     * here claimed that body "cannot swallow past its own `*\/}` into a
     * second, unrelated block" -- measured, across the 35 files this scan
     * walks, to swallow past TWENTY-EIGHT closes in one file alone
     * (`EmailToolsSection.tsx`), 617 real source lines gone dark across
     * three files. Non-greedy only means "try to stop as early as
     * possible"; it does not mean "cannot match an ordinary `*\/` that
     * isn't followed by `\s*\}`" -- and `[\s\S]*?` happily consumes an
     * unrelated `*\/` and keeps going until it finds one that IS, however
     * far away that is.
     *
     * The body below, `(?:[^*]|\*(?!\/))*`, is not non-greedy tuning; it is
     * a different guarantee. Every character it consumes is either not a
     * `*`, or a `*` not immediately followed by `/` -- so the body cannot
     * contain the two-character sequence `*\/` ANYWHERE, full stop. The
     * first real `*\/` in the text therefore always ends the body (there is
     * no way to consume past it and no later `*\/` to fall back to), and if
     * whatever follows isn't `\s*\}` the whole match fails at that start
     * position rather than extending to hunt for a later close. That is
     * what actually rules out the twenty-eight-block swallow, and it is a
     * structural property of the body's character class, not of
     * non-greediness.
     *
     * CORRECTED by an `opus` re-review of `56b3c138`'s fix, which brute-
     * forced 329,554,456 candidate strings rather than reasoning about one
     * more shape: the PREVIOUS version of this paragraph claimed
     * `{ /* x *\/ y }` -- non-whitespace between the comment's close and the
     * final `}` -- was "still theoretically matchable" and that this file's
     * structural test (below) would catch it if it appeared. Both halves
     * were false. The shape is structurally EXCLUDED, not merely unhit: the
     * pattern requires `\s*\}` immediately after the terminating `*\/`, so
     * non-whitespace content there (`y`) cannot match at all -- 0 of 329M
     * brute-forced strings had non-whitespace in that position. And had
     * such a match somehow existed, its body would carry no interior `*\/`
     * (the thing after the real close isn't part of the body), so the
     * structural test would have been SILENT on it, not catching it -- the
     * opposite of what the previous paragraph claimed.
     *
     * THE MECHANISM THAT ACTUALLY RULES OUT THE INTERFACE+JSDOC SHAPE (the
     * same review, measured rather than assumed): across this corpus there
     * are 118 positions where `{` is followed by whitespace and then `/*`.
     * This regex matches 111 of them -- every one a genuine `{/* ... *\/}`
     * JSX comment -- and DECLINES the other 7: the engine attempts a match
     * at each of those 7 positions and fails, because the body's `\s*\}`
     * requirement fails there (real code, not just whitespace, follows the
     * comment's close), so the whole match fails at that start position
     * instead of extending to hunt for a later, unrelated close. Zero
     * over-matches is a consequence of this, not a separate fact.
     *
     * CORRECTED (a THIRD review, of `3460f1a1`/`b4cfad05`, after the PM
     * transcribed the previous round's own verdict comment into a dispatch
     * near-verbatim and propagated its error): the 7 declined positions are
     * NOT all "`export interface Foo {` + `/** ... *\/` JSDoc", and only
     * some of them "defeated the untempered regex". Measured: of the 7, 3
     * are `export interface X {`, 2 are `interface X {` with no `export`,
     * one is `}: {` -- an inline object-type annotation in a destructured
     * parameter list, not an interface at all -- and one is
     * `onClose={() => {` followed by a plain `/* ... *\/` block comment in
     * `DashboardPage.tsx`, neither an interface nor a JSDoc. So the declined
     * class is broader than "interface plus JSDoc": it is ANY `{` block
     * whose first non-whitespace content is a block comment with real code
     * after that comment's close, whatever the `{` belongs to. And only
     * the 3 `export interface` positions actually over-matched under the
     * OLD, untempered regex -- exactly the 3 over-matches that regex
     * produced. The other 4 were declined by the old regex too, because
     * their files have no LATER `*\/}` for the body to swallow to; they
     * defeated nothing. The mechanism clause two sentences up (the `\s*\}`
     * requirement failing against real code) is measured true for all 7
     * regardless of shape, and is unaffected by this correction.
     *
     * A NARROWER RESIDUAL OF THE SAME FAMILY DOES SURVIVE, noted here
     * honestly rather than implying the structural test is total (same
     * review, demonstrated on a fixture, not found in this corpus): an
     * UNTERMINATED `{/*` sitting inside a template literal or a `//` line
     * comment -- text this regex cannot tell from real source at all -- can
     * let the body run on to the next GENUINE `*\/}`, swallowing real copy
     * in between with ZERO interior `*\/`. The structural test below is
     * blind to exactly this shape, by construction: there is nothing for it
     * to find. It is not a regression (the untempered regex had this
     * exposure too, plus the worse one this ticket fixed), and today's
     * corpus has no `{/*` inside any string, template literal or line
     * comment to trigger it -- but it is why this file's two real-file
     * positive controls (`pressSentence()`'s return value and "AI tools
     * you've used") exist beside the structural test rather than instead of
     * it: either one would catch this shape IN THE FILE IT SITS IN,
     * provided the swallowed span actually reaches that control string --
     * not unconditionally, and not in a file with no control at all -- in
     * exactly the place the structural test would not.
     *
     * THE BUG STEP 1 FIXES (ticket `ad53cb9`): a `{/* ... *\/}` JSX
     * comment's body lines start with neither `//` nor `*`, so before this
     * step they read as ordinary shipped copy -- the one place an author
     * would naturally explain why a retired sentence is banned (a comment
     * beside the copy it governs) was the one place the rule forbade
     * writing it. Found by `17cb833`'s implementer hitting exactly that;
     * see the inline note at `ApplicationPreferencesPage.tsx`'s
     * `resumeChoiceConsent` comment, left because this ticket did not exist
     * yet.
     *
     * All five steps are the same instrument trap `CLAUDE.md` documents
     * under "Anchor a comparison on a string that occurs ONCE": a search
     * that cannot tell "not there" from "the instrument could not see it".
     * Every mutant named above was measured surviving before its fix and
     * dying after it -- a hardening that was never shown killing something
     * is not a hardening. See this file's own fold-verification tests,
     * below, for step 1's mutation proof.
     */
    /**
     * Step 1's pattern, named so the structural test below can inspect its
     * own matches rather than carry a second copy of this regex that could
     * drift from the one `foldCopyForScan` actually runs. `matchAll` clones
     * the regex rather than mutating this one, so reusing this `/g` regex
     * in multiple places (here and in the structural test) is safe -- but
     * precisely because it CLONES, not because it ignores `lastIndex`:
     * `matchAll` reads `lastIndex` to seed that clone's starting position
     * (a non-zero `lastIndex` on this regex WOULD undercount a `matchAll`
     * call), it just never WRITES `lastIndex` back onto this shared object.
     * The actual safety here is `.replace()` resetting `lastIndex` to 0
     * after each call and nothing in this file ever calling `.test()` or
     * `.exec()` on this regex, which would advance it statefully.
     *
     * (Both `/` characters of the regex itself are escaped below
     * (`\/`) so this docblock's own `*\/` sequences cannot be mistaken for
     * the comment's close by a reader, or by a past draft of this exact
     * comment that wrote `/** *\/` unescaped and would have ended the
     * docblock two sentences early.)
     */
    // The body is captured in group 1 (parens added around the existing
    // `(?:...)` below) so the structural test can inspect exactly the body
    // text without reconstructing it by string surgery on `match[0]` --
    // see that test's own comment for the bug that reconstruction had.
    // A capturing group here does not change what `.replace(JSX_COMMENT_BLOCK, " ")`
    // does in `foldCopyForScan`: `.replace()` with a plain string
    // replacement ignores capture groups entirely.
    const JSX_COMMENT_BLOCK = /\{\s*\/\*((?:[^*]|\*(?!\/))*)\*\/\s*\}/g;

    const foldCopyForScan = (text: string): string =>
      text
        .replace(JSX_COMMENT_BLOCK, " ")
        .split("\n")
        .filter((line) => !/^\s*(\/\/|\/\*|\*)/.test(line))
        .join(" ")
        // Before the whitespace collapse, or `{" "}` still reads as a
        // token with a quoted space inside it rather than as a space.
        .replace(/\{\s*["']\s*["']\s*\}/g, " ")
        .replace(/[\u2018\u2019]/g, "'")
        .replace(/[\u201c\u201d]/g, '"')
        .replace(/\s+/g, " ");

    /**
     * The same file list the source scan below walks, hoisted so the
     * fold-verification tests can run `foldCopyForScan` (or inspect
     * `JSX_COMMENT_BLOCK`'s matches) over the REAL corpus rather than only
     * over hand-built fixtures -- the gap an `opus` review of `56b3c138`
     * found (ticket `ad53cb9`, F3): fixtures alone cannot produce the `{`
     * immediately followed by a `/** *\/` JSDoc shape that F1's over-match
     * needed to exist.
     */
    const listScannedFiles = (): string[] => {
      const srcRoot = join(import.meta.dirname, "..");
      const files: string[] = [];
      const walk = (dir: string) => {
        for (const entry of readdirSync(dir, { withFileTypes: true })) {
          const full = join(dir, entry.name);
          if (entry.isDirectory()) {
            walk(full);
          } else if (/\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name)) {
            files.push(full);
          }
        }
      };
      walk(srcRoot);
      return files;
    };

    it("RETIRED_CLAIMS stays non-trivial and every entry is already paste-safe (HAZARD A/B self-check)", () => {
      // HAZARD A: a shrunk or emptied array must not pass silently. Both
      // tripwire tests below repeat this same assertion against the same
      // array so that editing it out of ONE of them cannot disarm the
      // other.
      expect(RETIRED_CLAIMS.length).toBeGreaterThanOrEqual(13);

      // THE SELF-CHECK NEEDS ITS OWN GUARD, found by an `opus` re-review:
      // `expect(retired).toBe(pasteFold(retired))`, below, compares a
      // value to a function of ITSELF, so it holds for any identity-like
      // fold -- including a neutered `pasteFold` that folds nothing at
      // all. Measured: neutering `pasteFold` to `(s) => s` while adding a
      // curly-apostrophe needle left this test, and the whole suite,
      // green (57/57). So that loop is not itself evidence `pasteFold`
      // folds anything; this fixed, independent assertion is what makes
      // it evidence -- pinned to an input the loop above never controls,
      // and exercising two fold steps at once (curly-apostrophe fold AND
      // whitespace collapse). The apostrophe below is a real U+2019
      // character typed into the source, not a `’` escape: an
      // escape would only test JS string decoding, not the fold itself.
      expect(pasteFold("a’b  c")).toBe("a'b c");

      // HAZARD B: every entry must already equal its own paste-safety fold
      // -- a curly apostrophe, doubled space, or invisible Unicode "Cf"
      // character in the array itself would make that entry permanently
      // unmatchable by either reader. (`pasteFold` strips `\p{Cf}` as its
      // first step for exactly this reason -- see `pasteFold`'s own
      // comment, above, for the hole that left open before that step
      // existed.)
      for (const retired of RETIRED_CLAIMS) {
        expect(retired, `needle not paste-safe: ${JSON.stringify(retired)}`).toBe(
          pasteFold(retired),
        );
      }
    });

    // ======================================================================
    // THE TRIPWIRE: the retired claims must not come back, anywhere a user
    // can read them.
    //
    // Scanned over the SOURCE TEXT of every shipped file under apps/web/src
    // rather than over one rendered page, because the acceptance criterion
    // is about user-facing text in general: "no user-facing text claims
    // ApplyBot does not type or does not submit, once it does either."
    // Same instrument as RecruiterOutreachPane.test.tsx's own source scan
    // (ticket faa49d9, whose convention both of these follow; a third such
    // scan guarded the per-job presence control and went with its subject in
    // `ca53c77`), and the same honest limit -- a denylist catches the shapes
    // it names,
    // which here are the exact sentences that were true until 2026-12-30
    // and are false now. It is a regression tripwire, not a proof.
    //
    // THIS SCAN'S DIVISION OF LABOUR WITH THE RENDERED-TEXT TRIPWIRE BELOW
    // (ticket `5268e2f`): this one reads every shipped `.ts(x)` file under
    // `apps/web/src` regardless of whether anything ever renders it, so it
    // is the blanket that still catches a retired claim sitting in a path
    // this test suite never exercises (a different page, an error branch,
    // behind a feature flag). What it CANNOT do is see past how the text is
    // assembled at compile- or run-time -- see the rendered-text tripwire's
    // own comment for the five-plus-two ways that defeats it. Keep both;
    // neither one subsumes the other.
    // ======================================================================
    it("no shipped web source claims ApplyBot never types or never submits", () => {
      const files = listScannedFiles();

      const readable = (file: string): string => foldCopyForScan(readFileSync(file, "utf8"));

      // Positive control, scoped to what is actually being scanned: the new
      // copy must be FOUND by this exact reader before a zero from it means
      // anything.
      expect(files.length).toBeGreaterThan(20);
      // HAZARD A (see RETIRED_CLAIMS's own comment, above): repeated here
      // so that shrinking the shared array cannot disarm THIS test while
      // the self-check test above still passes against a stale copy.
      expect(RETIRED_CLAIMS.length).toBeGreaterThanOrEqual(13);
      expect(files.map(readable).join(" ")).toContain("What you pick above is what ApplyBot does.");
      // A SECOND positive control, specific to ticket `ad53cb9`'s fold:
      // "AI tools you've used" is this page's real, shipped label, sitting
      // immediately after a real `{/* Ticket 6a18ebe ... */}` JSX comment
      // block in ApplicationPreferencesPage.tsx. If the new fold step over-
      // stripped (e.g. ate past its own comment's close, or ate the
      // following line too), this is the control that would catch it --
      // proving the fold removes the COMMENT without collaterally removing
      // the real copy beside it.
      expect(files.map(readable).join(" ")).toContain("AI tools you've used");

      for (const retired of RETIRED_CLAIMS) {
        const offenders = files.filter((file) => readable(file).includes(retired));
        expect(offenders, `retired claim back on screen: ${JSON.stringify(retired)}`).toEqual([]);
      }
    });

    // ======================================================================
    // TICKET `ad53cb9`, FINDING F3 (an `opus` review of `56b3c138`): the
    // fixture-based tests below this one cannot produce the shape that
    // defeated the first version of step 1's regex -- a `{` whose next
    // non-whitespace is a `/** ... */` JSDoc (the real case:
    // `export interface ApplyBotHeldSessionViewProps {` followed by its own
    // doc comment) -- because nobody would hand-write that into a one-line
    // fixture. Both tests below run over the REAL corpus instead, which is
    // what F1 needed to be caught by in the first place.
    // ======================================================================
    it("JSX_COMMENT_BLOCK's matches never contain an interior */ (structural guarantee, ad53cb9 review fix F1/F2)", () => {
      // This is the property that actually rules out a cross-block
      // swallow, stated as a property rather than a per-file line count:
      // a per-file list rots the next time a file is added or reordered,
      // while "no match body smuggles a second comment's close inside it"
      // stays true regardless of which files exist. The PREVIOUS version of
      // this regex (plain `[\s\S]*?`) failed this exact property -- its
      // matches could, and on this corpus did, contain multiple `*/`
      // occurrences, one of them 28 real comment-closes away from where
      // the match started.
      const files = listScannedFiles();
      // Positive control: the corpus this property is checked against must
      // not be empty, and must actually contain `{/* ... */}` blocks for
      // the property to be checking anything.
      expect(files.length).toBeGreaterThan(20);
      let totalMatches = 0;
      for (const file of files) {
        const source = readFileSync(file, "utf8");
        for (const match of source.matchAll(JSX_COMMENT_BLOCK)) {
          totalMatches += 1;
          // `match[1]` is JSX_COMMENT_BLOCK's own captured body -- the text
          // between `{/*` and the terminating `*/}` -- taken directly from
          // the regex rather than reconstructed by stripping the trailing
          // `*/}` off `match[0]` with a second pattern.
          //
          // AN EARLIER VERSION OF THIS TEST DID THAT REIMPLEMENTATION
          // (`match[0].replace(/\*\/\s*\}$/, "")`, fixed by an `opus`
          // review, F2): it leaves the OPENING `{/*` in place, so a
          // legally-formed comment written `{/*/ ... */}` (body starting
          // with `/`) has its naive "body" still contain a `*/` formed from
          // the opening delimiter's own `*` plus the very next `/` -- a
          // false positive on a comment this regex matches correctly.
          // Measured: 5,273 such strings in a 329M-string brute force, 0 in
          // today's corpus, so this failed loud rather than permissively --
          // but using the regex's own capture group removes the bug rather
          // than documenting around it.
          const body = match[1];
          expect(
            body.includes("*/"),
            `JSX_COMMENT_BLOCK match in ${file} contains an interior */ : ${JSON.stringify(match[0].slice(0, 200))}`,
          ).toBe(false);
        }
      }
      // Positive control: this property is vacuously true over an empty
      // set of matches, so a run that found ZERO matches would pass this
      // test while proving nothing. The real corpus has 100+ genuine
      // `{/* ... */}` blocks (ApplicationPreferencesPage.tsx alone has 2,
      // PreferencesPage.tsx has many more), so require a real floor.
      expect(totalMatches).toBeGreaterThan(20);
    });

    it("the {/* ... */} fold does not go dark across a real file's */ -heavy region (ApplyBotHeldSessionView.tsx, ad53cb9 review fix F1/F3)", () => {
      // `ApplyBotHeldSessionView.tsx` is the file the review found 424
      // lines of wrongly swallowed by the first version of this fold,
      // starting right after `export interface
      // ApplyBotHeldSessionViewProps {`'s JSDoc -- and `RETIRED_CLAIMS`'s
      // own comment explains the whole-tree scan exists BECAUSE two of its
      // needles came from this exact file. A fixture can't reproduce that
      // shape; this test reads the real file.
      const file = join(
        import.meta.dirname,
        "..",
        "components",
        "dashboard",
        "ApplyBotHeldSessionView.tsx",
      );
      const source = readFileSync(file, "utf8");
      const folded = foldCopyForScan(source);

      // Positive control sitting INSIDE the span the old regex swallowed:
      // `pressSentence()`'s real, shipped return value, a few lines after
      // the `export interface ApplyBotHeldSessionViewProps {` + JSDoc shape
      // that caused the over-match. If the fold ever regresses to eating
      // past that brace again, this string -- genuine user-facing copy --
      // disappears from `folded` exactly the way the review's planted
      // needle did.
      expect(folded).toContain("Submitted. The employer's system confirmed it.");

      // HAZARD A, repeated for the same reason as every other loop over
      // this array.
      expect(RETIRED_CLAIMS.length).toBeGreaterThanOrEqual(13);
      // None of the 13 retired sentences are genuinely present in this
      // file's shipped copy today (they are discussed, in comments, not
      // displayed) -- confirmed here rather than assumed, because a retired
      // sentence genuinely present in this file would make the assertion
      // below meaningless.
      for (const retired of RETIRED_CLAIMS) {
        expect(
          folded,
          `retired claim present in ApplyBotHeldSessionView.tsx: ${retired}`,
        ).not.toContain(retired);
      }
    });

    // ======================================================================
    // TICKET `ad53cb9` -- PROOF THE JSX-COMMENT FOLD DID NOT BLUNT THE
    // INSTRUMENT. A scanner made MORE PERMISSIVE is exactly what this
    // project distrusts (`CLAUDE.md`, "a test that cannot fail is not
    // evidence"), so this is not a demonstration, it is the deliverable:
    // every RETIRED_CLAIMS sentence is mutated into BOTH shapes below and
    // the fold is asserted against `foldCopyForScan` directly -- the exact
    // function the scan above calls, not a second copy of its logic that
    // could drift from the real one.
    //
    // Fixture strings, not real source files, on purpose: proving this does
    // not require (and must not require) ever shipping a retired sentence
    // into committed production JSX, even transiently, even as a comment --
    // that is the one thing `RETIRED_CLAIMS` exists to keep off this
    // project's real surfaces.
    // ======================================================================
    it("a {/* ... */} JSX comment may quote any retired sentence without tripping the scan (ad53cb9)", () => {
      // HAZARD A, repeated for the same reason as every other loop over
      // this array: shrinking RETIRED_CLAIMS must not be able to disarm
      // this test while the others stay green.
      expect(RETIRED_CLAIMS.length).toBeGreaterThanOrEqual(13);

      for (const retired of RETIRED_CLAIMS) {
        // Shaped exactly like the real comments in ApplicationPreferencesPage.tsx
        // and ApplyBotHeldSessionView.tsx: `{/*` alone on its line, the quoted
        // sentence on its own indented line, `*/}` alone on its line.
        const fixture = [
          '            <div className="flex flex-col gap-1">',
          "              {/*",
          `                Retired claim under discussion, not display: "${retired}"`,
          "                is banned from shipped copy -- see RETIRED_CLAIMS.",
          "              */}",
          '              <p data-testid="real-copy">Real copy beside the comment, unaffected.</p>',
          "            </div>",
        ].join("\n");

        const folded = foldCopyForScan(fixture);
        expect(
          folded,
          `comment-quoted retired claim tripped the scan: ${JSON.stringify(retired)}`,
        ).not.toContain(retired);
        // Positive control, scoped to this exact fixture: the fold must not
        // have eaten the real copy sitting right next to the comment it
        // removed -- "found nothing" must mean "nothing to find", not "the
        // fold ate too much".
        expect(folded).toContain("Real copy beside the comment, unaffected.");
      }
    });

    it("the same retired sentence in shipped JSX (no comment wrapper) still fails the scan (ad53cb9 regression proof)", () => {
      // HAZARD A, repeated for the same reason as above.
      expect(RETIRED_CLAIMS.length).toBeGreaterThanOrEqual(13);

      for (const retired of RETIRED_CLAIMS) {
        // The same sentence, this time as real shipped JSX text, with no
        // `{/* ... */}` wrapper at all -- the regression this ticket must
        // not introduce. If the fold above ever widens to swallow this
        // shape too, this is the test that catches it.
        const fixture = [
          '            <div className="flex flex-col gap-1">',
          `              <p data-testid="regressed-copy">${retired}</p>`,
          "            </div>",
        ].join("\n");

        const folded = foldCopyForScan(fixture);
        expect(
          folded,
          `retired claim shipped as plain JSX was NOT caught: ${JSON.stringify(retired)}`,
        ).toContain(retired);
      }
    });

    // ======================================================================
    // THE RENDERED-TEXT TRIPWIRE (ticket `5268e2f`). The scan above reads
    // characters in a FILE; this one reads characters in the DOM, which is
    // a different population and closes a different class of hole.
    //
    // `fbf4c11`'s `fable` review mutated the source scanner above and found
    // five probes that survive it, every one because the compiler or the
    // runtime assembles the final text at a point a source-text scan never
    // looks:
    //
    //   P1  zero-width space U+200B spliced into a word
    //   P7  soft hyphen U+00AD spliced into a word
    //   P3  the needle split across two adjacent JSX expressions,
    //       `{"ApplyBot never "}{"submits ..."}`
    //   P4  an HTML entity, `doesn&apos;t`
    //   P6  a template literal, `` `ApplyBot ${"never"} submits ...` ``
    //
    // and one that is not an encoding trick at all, and is the real reason
    // this test exists:
    //
    //   P5  a JSX text line that happens to start with `*` -- dropped by
    //       the scan above's COMMENT filter (`!/^\s*(\/\/|\/\*|\*)/`),
    //       which cannot tell a real user-facing line from an actual
    //       comment. Ordinary formatting, not malice, defeats it.
    //
    // Two more were already closed in the scan above with explicit regex
    // folds:
    //
    //   M7b the needle split by JSX's whitespace token, `never{" "}submits`
    //   M8  a curly apostrophe, `doesn't` typed or pasted as U+2019
    //
    // ALL EIGHT DIE HERE, measured by planting each one into this page and
    // watching this test fail, then reverting -- and the reason each one
    // dies is different, which is the actual argument for reading rendered
    // output instead of adding an eighth regex to the scan above:
    //
    //   - P3 and M7b need NO handling at all. `document.body.textContent`
    //     concatenates DOM text nodes in document order with no separator,
    //     so two adjacent JSX expressions, or a `{" "}` whitespace token,
    //     read as exactly the text a user sees -- the split only ever
    //     existed in source syntax, never in the DOM.
    //   - P4 needs NO handling either, for a different reason: JSX decodes
    //     named HTML entities in text children AT COMPILE TIME (the same
    //     rule that lets you write `&amp;` in JSX text), so `&apos;` is
    //     already a literal apostrophe by the time `render()` runs.
    //   - P6 needs NO handling: a template literal is evaluated by the JS
    //     engine before React ever sees the resulting string.
    //   - P5 needs NO handling, and this is the point of the whole ticket:
    //     there is no such thing as a "comment" in rendered output, so the
    //     one filter step this mechanism omits entirely is exactly the one
    //     that had a hole.
    //   - P1 and P7 are new normalisation, NOT "same as the scan above
    //     did" (an earlier draft of this comment said that, and it was
    //     wrong -- corrected the same day an `opus` review caught it). The
    //     source scan above folds curly quotes, but it never strips a
    //     zero-width space or soft hyphen -- that is exactly why P1/P7
    //     survive it. M8 (curly quote) IS the one case genuinely carried
    //     over unchanged from the scan above. So of the three real
    //     exceptions, two are this mechanism's own new work and one is
    //     inherited.
    //   - Widened further by the same review, which found FOUR MORE
    //     survivors by mutation in one pass: ZERO-WIDTH NON-JOINER
    //     (U+200C), ZERO-WIDTH JOINER (U+200D), WORD JOINER (U+2060), and
    //     BYTE-ORDER-MARK-AS-ZWNBSP (U+FEFF) -- every one a literal,
    //     present, invisible character the same way P1/P7 are. Rather than
    //     naming a sixth, seventh and eighth exception by hand, `readable`
    //     below strips the whole Unicode "Cf" (Format) general category in
    //     one class (`\p{Cf}`, which already subsumes U+00AD and U+200B,
    //     so the two are no longer named separately in the regex itself).
    //     This is a category, not an enumeration, so it does not need a
    //     ninth exception found by the next mutation pass -- but it is
    //     still an enumeration of ONE Unicode general category, and a
    //     malicious or merely obscure invisible character from a different
    //     category (e.g. a default-ignorable combining mark) is not ruled
    //     out. Malice-only in either case: none of these characters are a
    //     plausible accidental paste.
    //
    // WHAT THIS MECHANISM CANNOT SEE, named here so the next person does
    // not have to rediscover it by mutation:
    //   - Any state this test never renders into. This test renders the
    //     page's ready state in both submission modes (`it.each` below) --
    //     a retired claim sitting in an error branch, a different page, or
    //     behind `APPLYBOT_UI_ENABLED` would never reach
    //     `document.body.textContent` here. The source-text scan above is
    //     the blanket for that -- it is read regardless of whether any test
    //     ever renders the file -- which is why BOTH tripwires stay;
    //     neither replaces the other.
    //   - Non-text DOM content, with a precision an `opus` review added:
    //     this splits into two different cases, not one. A LITERAL
    //     attribute value (`title="ApplyBot never submits"`) never reaches
    //     `textContent`, but IS still plain source text, so the scan above
    //     still catches it. A RUNTIME-ASSEMBLED attribute
    //     (`` title={`...${"never"}...`} ``) escapes BOTH tripwires: the
    //     scan above sees only the unevaluated template-literal source, and
    //     this one never looks at attributes at all. No test here covers
    //     that combination; it would need a dedicated attribute scan.
    //   - A `\u` escape sequence typed directly into JSX TEXT (not a JS
    //     string literal), e.g. a literal `su\u200bmits` typed as a text
    //     child. JSX text does not decode `\u` escapes (only JS string
    //     literals do), so that sequence reaches the DOM as the literal
    //     six characters `\`, `u`, `2`, `0`, `0`, `b` -- not a decoded
    //     character -- and survives both tripwires. Found by an `opus`
    //     review while re-deriving these probes; noted here, not fixed,
    //     because it is the same mistake this test's own author made once
    //     while writing the mutation harness that verified this file (an
    //     escape sequence is not the same probe as a literal character),
    //     so it is realistic enough that a future copy-edit (human or LLM)
    //     could reproduce it by hand.
    // ======================================================================
    it.each(["prep_only", "submit_on_behalf"] as const)(
      "no rendered ApplyBot preferences copy claims ApplyBot never types or never submits, with submissionMode=%s",
      async (submissionMode) => {
        stubApi({ prefs: { ...DEFAULTS, submissionMode } });
        await renderReady();

        const renderedText = (): string =>
          (document.body.textContent ?? "")
            // Every Unicode "Format" (Cf) character in one class -- see the
            // comment above for why this replaced naming U+200B/U+00AD by
            // hand, and what it still does not cover. The `u` flag is
            // required for `\p{...}` property escapes.
            .replace(/\p{Cf}/gu, "")
            .replace(/[\u2018\u2019]/g, "'")
            .replace(/[\u201c\u201d]/g, '"')
            .replace(/\s+/g, " ")
            .trim();

        const text = renderedText();

        // Positive control: the current copy must be FOUND by this exact
        // reader before a zero from it means anything (ticket `5268e2f`'s
        // acceptance criterion). Remove the live copy and this line is what
        // fails.
        expect(text).toContain("What you pick above is what ApplyBot does.");

        // HAZARD A (see RETIRED_CLAIMS's own comment, above): repeated here
        // for the same reason as the source scan's copy of this assertion
        // -- shrinking the shared array must not be able to disarm this
        // test while leaving the other one (or the self-check above) green.
        expect(RETIRED_CLAIMS.length).toBeGreaterThanOrEqual(13);

        for (const retired of RETIRED_CLAIMS) {
          expect(
            text,
            `retired claim back on screen (rendered): ${JSON.stringify(retired)}`,
          ).not.toContain(retired);
        }
      },
    );

    // A caveat on the mechanism itself, not a probe: `document.body.
    // textContent` concatenates sibling text nodes with NO separator, so a
    // junction between two unrelated, independently-true elements could in
    // principle form a banned phrase that neither element contains on its
    // own (e.g. one element ending "...it never" immediately followed by
    // another starting "submits..."). Contrived, and the failure direction
    // is safe -- a false positive (an unnecessary investigation), never a
    // missed regression -- but worth knowing before treating a future
    // failure here as proof the copy itself regressed without reading the
    // surrounding elements first.

    it("renders every saved field from the API", async () => {
      stubApi({
        prefs: FULL,
        configured: true,
        disclosures: { ...NO_DISCLOSURES, gender: "female", pronouns: "decline_to_answer" },
      });
      await renderReady();

      expect(screen.getByTestId("firstName-input")).toHaveValue("Nicole");
      expect(screen.getByTestId("middleName-input")).toHaveValue("Q");
      expect(screen.getByTestId("lastName-input")).toHaveValue("Example");
      expect(screen.getByTestId("email-input")).toHaveValue("nicole@example.com");
      expect(screen.getByTestId("phone-input")).toHaveValue("555-0100");
      expect(screen.getByTestId("city-input")).toHaveValue("Portland, OR");
      expect(screen.getByTestId("linkedinUrl-input")).toHaveValue(FULL.linkedinUrl);
      expect(screen.getByTestId("githubUrl-input")).toHaveValue(FULL.githubUrl);
      expect(screen.getByTestId("authorizedToWorkInUs-option-yes")).toBeChecked();
      expect(screen.getByTestId("requiresSponsorship-option-no")).toBeChecked();
      expect(screen.getByTestId("currentLocation-input")).toHaveValue("Portland, OR");
      expect(screen.getByTestId("maxTravelPercent-input")).toHaveValue("40");
      expect(screen.getByTestId("salaryAsk-option-fixed_amount")).toBeChecked();
      expect(screen.getByTestId("fixedSalaryAskUsd-input")).toHaveValue("140000");
      expect(screen.getByTestId("minAnnualSalaryUsd-input")).toHaveValue("100000");
      expect(screen.getByTestId("optInSms-checkbox")).toBeChecked();
      expect(screen.getByTestId("backgroundCheckConsent-checkbox")).toBeChecked();
      expect(screen.getByTestId("yearsOfExperience-input")).toHaveValue("12");
      expect(screen.getByTestId("skill-name-0")).toHaveValue("Python");
      expect(screen.getByTestId("skill-rating-0")).toHaveValue("7");
      expect(screen.getByText("Claude")).toBeInTheDocument();
      expect(screen.getByTestId("howDidYouHearAboutUs-input")).toHaveValue("A friend");
      expect(screen.getByTestId("resumeUploadConsent-checkbox")).toBeChecked();
      expect(screen.getByTestId("resumeChoiceConsent-checkbox")).toBeChecked();
      expect(screen.getByTestId("submissionMode-option-submit_on_behalf")).toBeChecked();
      expect(screen.getByTestId("gender-option-female")).toBeChecked();
      expect(screen.getByTestId("pronouns-option-decline_to_answer")).toBeChecked();
    });
  });

  describe("round trip: every stored field is editable and saves", () => {
    it("fills every field from the API defaults and PUTs exactly the expected body", async () => {
      const api = stubApi();
      await renderReady();

      // Basics
      setText("firstName-input", "Nicole");
      setText("middleName-input", "Q");
      setText("lastName-input", "Example");
      setText("email-input", "nicole@example.com");
      setText("phone-input", "555-0100");
      setText("city-input", "Portland, OR");
      setText("linkedinUrl-input", "https://www.linkedin.com/in/example");
      setText("githubUrl-input", "https://github.com/example");
      // Eligibility
      fireEvent.click(screen.getByTestId("authorizedToWorkInUs-option-yes"));
      fireEvent.click(screen.getByTestId("requiresSponsorship-option-no"));
      fireEvent.click(screen.getByTestId("usCitizen-option-yes"));
      fireEvent.click(screen.getByTestId("canStartImmediately-option-yes"));
      // Location
      setText("currentLocation-input", "Portland, OR");
      fireEvent.click(screen.getByTestId("willingToRelocate-option-no"));
      fireEvent.click(screen.getByTestId("officeDaysOk-option-yes"));
      setText("maxTravelPercent-input", "40");
      // Pay
      fireEvent.click(screen.getByTestId("salaryAsk-option-fixed_amount"));
      setText("fixedSalaryAskUsd-input", "140000");
      setText("minAnnualSalaryUsd-input", "$100,000");
      // Opt-ins
      for (const key of ["optInNewsletters", "optInJobAlerts", "optInSms", "optInWhatsapp"]) {
        fireEvent.click(screen.getByTestId(`${key}-checkbox`));
      }
      // Background
      fireEvent.click(screen.getByTestId("hasOutsideBusiness-option-no"));
      fireEvent.click(screen.getByTestId("hasNonCompete-option-no"));
      fireEvent.click(screen.getByTestId("hasGovernmentTiesOrConflicts-option-no"));
      fireEvent.click(screen.getByTestId("backgroundCheckConsent-checkbox"));
      // Experience
      setText("yearsOfExperience-input", "12");
      fireEvent.click(screen.getByTestId("add-skill-button"));
      setText("skill-name-0", "Python");
      fireEvent.change(screen.getByTestId("skill-rating-0"), { target: { value: "7" } });
      const toolInput = screen.getByTestId("ai-tool-chip-input");
      fireEvent.change(toolInput, { target: { value: "Claude" } });
      fireEvent.keyDown(toolInput, { key: "Enter" });
      // Misc
      setText("howDidYouHearAboutUs-input", "A friend");
      fireEvent.click(screen.getByTestId("resumeUploadConsent-checkbox"));
      fireEvent.click(screen.getByTestId("resumeChoiceConsent-checkbox"));
      // Submission mode
      fireEvent.click(screen.getByTestId("submissionMode-option-submit_on_behalf"));

      clickSave();
      await waitFor(() => {
        expect(window.location.pathname).toBe("/dashboard");
      });

      const [put] = api.calls("PUT", PREFS_URL);
      expect(new Headers(put.headers).get("content-type")).toBe("application/json");
      expect(JSON.parse(put.body as string)).toEqual(FULL);
      // Disclosures were never touched, so no disclosures row is written.
      expect(api.calls("PUT", DISCLOSURES_URL)).toHaveLength(0);
    });

    it("saves loaded values back unchanged, and clears answers back to null", async () => {
      const api = stubApi({ prefs: FULL, configured: true });
      await renderReady();

      // Clear a text field, a yes/no answer and a number back to "not answered".
      setText("middleName-input", "   ");
      fireEvent.click(screen.getByTestId("usCitizen-clear"));
      setText("maxTravelPercent-input", "");
      fireEvent.click(screen.getByTestId("skill-remove-0"));

      clickSave();
      await waitFor(() => {
        expect(window.location.pathname).toBe("/dashboard");
      });

      expect(JSON.parse(api.calls("PUT", PREFS_URL)[0].body as string)).toEqual({
        ...FULL,
        middleName: null,
        usCitizen: null,
        maxTravelPercent: null,
        skillRatings: {},
      });
    });

    it("edits an existing Python rating and adds a second skill", async () => {
      const api = stubApi({ prefs: FULL, configured: true });
      await renderReady();

      fireEvent.change(screen.getByTestId("skill-rating-0"), { target: { value: "8" } });
      fireEvent.click(screen.getByTestId("add-skill-button"));
      setText("skill-name-1", "TypeScript");
      fireEvent.change(screen.getByTestId("skill-rating-1"), { target: { value: "9" } });

      clickSave();
      await waitFor(() => {
        expect(window.location.pathname).toBe("/dashboard");
      });
      expect(JSON.parse(api.calls("PUT", PREFS_URL)[0].body as string).skillRatings).toEqual({
        Python: 8,
        TypeScript: 9,
      });
    });

    it("tells the user to list only skills they've actually used", async () => {
      stubApi();
      await renderReady();
      expect(screen.getByTestId("skills-honesty-note")).toHaveTextContent(/actually used/i);
    });

    it("describes resume-upload consent as covering resumes already uploaded", async () => {
      stubApi();
      await renderReady();
      expect(screen.getByTestId("resumeUploadConsent-checkbox")).not.toBeChecked();
      expect(screen.getByTestId("resume-consent-scope")).toHaveTextContent(/already uploaded/i);
    });

    // ======================================================================
    // TICKET 17cb833 -- THE COPY IS THE FEATURE. Nicole's design is "explain
    // the default, then let them opt out of it", so a disclosure that does
    // not state the default is the whole design failing, not a wording nit.
    //
    // WHY THESE ARE PINNED RATHER THAN LEFT TO THE TRIPWIRES ABOVE: the
    // RETIRED_CLAIMS scans are a DENYLIST -- they catch a sentence that came
    // back, and cannot notice one that went away. Every claim below is one
    // this page is required to MAKE, which needs its own positive
    // assertion.
    //
    // AND NOTHING WAS ADDED TO RETIRED_CLAIMS BY THIS TICKET, deliberately:
    // checked by grep over `apps/web/src` before writing this copy, no
    // shipped sentence anywhere claimed that ApplyBot always asks which
    // resume to send, or that it never picks one -- the only asking copy
    // lives in the API's own pause summary, which still describes exactly
    // what a non-consenting user gets. There was no sentence to retire. If
    // a future ticket makes "it asks you which one -- every time" false for
    // somebody who left the box unticked, THAT one goes in the array.
    // ======================================================================
    const consentCopy = (): string =>
      (screen.getByTestId("resume-choice-consent-disclosure").textContent ?? "")
        .replace(/\s+/g, " ")
        .trim();

    it("17cb833: defaults to ASK on screen, unticked, for a user who has never saved", async () => {
      stubApi();
      await renderReady();
      expect(screen.getByTestId("resumeChoiceConsent-checkbox")).not.toBeChecked();
    });

    it("17cb833: states the unticked default -- that ApplyBot asks, every time", async () => {
      stubApi();
      await renderReady();
      expect(consentCopy()).toContain("Leave this unticked and you choose.");
      expect(consentCopy()).toContain("asks you which one -- every time, on every application");
    });

    it("17cb833: states what ticking it does, in her own terms -- the highest-scoring resume, tailored ones included", async () => {
      stubApi();
      await renderReady();
      expect(consentCopy()).toContain(
        "Tick it and ApplyBot picks the resume itself -- the highest-scoring one it has for that job.",
      );
      // Her sentence: "including tailored ones that are often the highest
      // score." The copy has to say that, because the tailored file is the
      // surprising half of the default.
      expect(consentCopy()).toContain("tailored for that exact posting");
      expect(consentCopy()).toMatch(/compared against your others on its score/);
    });

    it("17cb833: does not promise the file is SENT without saying the upload consent decides that", async () => {
      // REQUIRED FIX from the `fable` review, 2027-01-01, and the reason it
      // is a copy RULE here and not a nit. This paragraph used to open "Tick
      // it and ApplyBot sends your highest-scoring resume for that job",
      // which is false for a user with `resumeUploadConsent` unticked:
      // `fields/plan.ts`'s `resumeFill` returns
      // `unanswered("resume_consent_withheld", "resume_not_attached")`, a
      // required file control becomes an `ask`, and the job pauses with
      // nothing attached. A sentence true for most users and false for one
      // configuration is exactly the shape `fbf4c11` retired.
      //
      // So the promise is now SPLIT: ticking this box decides who PICKS, and
      // the box above decides whether the pick is ever sent. The assertion
      // below is on the dependency being stated, not on any one wording of
      // it.
      stubApi();
      await renderReady();
      expect(consentCopy()).toContain("depends on the box above");
      expect(consentCopy()).toContain(
        "with resume uploading unticked, nothing is attached whatever you choose here",
      );
      // And the unconditional form must not come back.
      expect(consentCopy()).not.toContain(
        "ApplyBot sends your highest-scoring resume for that job",
      );
    });

    it("17cb833: states BOTH limits -- the no-score fallback and an answer she already gave", async () => {
      // These are the two places the behaviour is not "ApplyBot picks", so
      // they are the two a user would otherwise discover by surprise.
      stubApi();
      await renderReady();
      expect(consentCopy()).toContain(
        "If none of your resumes has a score for that job there is no highest-scoring one, so it asks you anyway.",
      );
      expect(consentCopy()).toContain("ticking this never swaps out a file you picked yourself");
    });

    it("17cb833: claims nothing about ordering, ranking or priority -- the trap Nicole named and excluded", async () => {
      // Her words: "they could consent or not, and then after they could
      // consent or not, they could choose a lot of ordering." Copy that
      // implies an order the user can set would promise a feature this
      // ticket deliberately does not build.
      stubApi();
      await renderReady();
      for (const absent of ["order", "rank", "priority", "preferred resume", "first choice"]) {
        expect(consentCopy().toLowerCase(), absent).not.toContain(absent);
      }
    });

    it("offers exactly the two submission modes, as radios", async () => {
      stubApi();
      await renderReady();
      const radios = within(screen.getByTestId("submissionMode-group")).getAllByRole("radio");
      expect(radios.map((radio) => (radio as HTMLInputElement).value)).toEqual([
        "prep_only",
        "submit_on_behalf",
      ]);
      // The API's own default for an unsaved user.
      expect(screen.getByTestId("submissionMode-option-prep_only")).toBeChecked();
    });
  });

  describe("voluntary disclosures", () => {
    it.each(DISCLOSURE_GROUPS)(
      "%s is a real radio group with every option and nothing pre-selected",
      async (name, values) => {
        stubApi();
        await renderReady();

        const group = screen.getByTestId(`${name}-group`);
        const radios = within(group).getAllByRole("radio") as HTMLInputElement[];
        expect(radios.map((radio) => radio.value)).toEqual([...values]);
        for (const radio of radios) {
          expect(radio).not.toBeChecked();
          expect(radio).toBeEnabled();
          expect(radio.name).toBe(name);
        }
        // No checkbox standing in for the question.
        expect(within(group).queryAllByRole("checkbox")).toHaveLength(0);
        // "Decline" is an ordinary option among the others, not the first/default.
        expect(radios.length).toBeGreaterThan(2);
        expect(within(group).queryByTestId(`${name}-clear`)).not.toBeInTheDocument();
      },
    );

    it("lets every option, including non-decline answers, be chosen and saved", async () => {
      const api = stubApi();
      await renderReady();

      fireEvent.click(screen.getByTestId("race-option-asian"));
      fireEvent.click(screen.getByTestId("gender-option-non_binary"));
      fireEvent.click(screen.getByTestId("veteranStatus-option-protected_veteran"));
      fireEvent.click(screen.getByTestId("disabilityStatus-option-decline_to_answer"));
      fireEvent.click(screen.getByTestId("pronouns-option-they_them"));
      // Change of mind within a group: single choice, last one wins.
      fireEvent.click(screen.getByTestId("race-option-white"));
      expect(screen.getByTestId("race-option-asian")).not.toBeChecked();

      clickSave();
      await waitFor(() => {
        expect(window.location.pathname).toBe("/dashboard");
      });

      const [put] = api.calls("PUT", DISCLOSURES_URL);
      expect(JSON.parse(put.body as string)).toEqual({
        race: "white",
        gender: "non_binary",
        veteranStatus: "protected_veteran",
        disabilityStatus: "decline_to_answer",
        pronouns: "they_them",
      });
      // Disclosures never ride along on the main PUT (the API would reject them).
      const mainBody = JSON.parse(api.calls("PUT", PREFS_URL)[0].body as string);
      expect(mainBody).not.toHaveProperty("race");
      expect(mainBody).not.toHaveProperty("gender");
    });

    it("'Clear answer' returns a question to unanswered (null), distinct from declining", async () => {
      const api = stubApi({
        disclosures: { ...NO_DISCLOSURES, gender: "decline_to_answer", race: "asian" },
      });
      await renderReady();

      fireEvent.click(screen.getByTestId("gender-clear"));
      for (const value of GENDER_OPTIONS) {
        expect(screen.getByTestId(`gender-option-${value}`)).not.toBeChecked();
      }

      clickSave();
      await waitFor(() => {
        expect(window.location.pathname).toBe("/dashboard");
      });
      expect(JSON.parse(api.calls("PUT", DISCLOSURES_URL)[0].body as string)).toEqual({
        ...NO_DISCLOSURES,
        race: "asian",
      });
    });

    it("does not PUT disclosures when they are unchanged from what was loaded", async () => {
      const api = stubApi({ disclosures: { ...NO_DISCLOSURES, race: "asian" } });
      await renderReady();

      // Touch and revert: no net change.
      fireEvent.click(screen.getByTestId("race-option-white"));
      fireEvent.click(screen.getByTestId("race-option-asian"));

      clickSave();
      await waitFor(() => {
        expect(window.location.pathname).toBe("/dashboard");
      });
      expect(api.calls("PUT", DISCLOSURES_URL)).toHaveLength(0);
      expect(api.calls("PUT", PREFS_URL)).toHaveLength(1);
    });

    describe("deleting them", () => {
      it("is not offered when nothing is saved", async () => {
        stubApi();
        await renderReady();
        expect(screen.queryByTestId("delete-disclosures-button")).not.toBeInTheDocument();
      });

      it("asks first, then DELETEs with no Content-Type header and no body, and clears the answers", async () => {
        const api = stubApi({ disclosures: { ...NO_DISCLOSURES, race: "asian" } });
        await renderReady();

        fireEvent.click(screen.getByTestId("delete-disclosures-button"));
        expect(api.calls("DELETE", DISCLOSURES_URL)).toHaveLength(0);
        expect(screen.getByTestId("delete-disclosures-confirm")).toHaveTextContent(
          /other ApplyBot preferences are not affected/i,
        );

        fireEvent.click(screen.getByTestId("delete-disclosures-confirm-button"));
        await waitFor(() => {
          expect(screen.getByTestId("delete-disclosures-status")).toHaveTextContent(/deleted/i);
        });

        const [init] = api.calls("DELETE", DISCLOSURES_URL);
        expect(init.body).toBeUndefined();
        expect(new Headers(init.headers).has("content-type")).toBe(false);
        expect(screen.getByTestId("race-option-asian")).not.toBeChecked();
        expect(screen.queryByTestId("delete-disclosures-button")).not.toBeInTheDocument();
        // Deleting is not a save: no PUT of anything, no redirect.
        expect(api.calls("PUT", PREFS_URL)).toHaveLength(0);
        expect(window.location.pathname).toBe("/application-preferences");
        expect(api.state.disclosures).toEqual(NO_DISCLOSURES);
      });

      it("can be cancelled", async () => {
        const api = stubApi({ disclosures: { ...NO_DISCLOSURES, race: "asian" } });
        await renderReady();

        fireEvent.click(screen.getByTestId("delete-disclosures-button"));
        fireEvent.click(screen.getByRole("button", { name: "Cancel" }));

        expect(screen.queryByTestId("delete-disclosures-confirm")).not.toBeInTheDocument();
        expect(api.calls("DELETE", DISCLOSURES_URL)).toHaveLength(0);
        expect(screen.getByTestId("race-option-asian")).toBeChecked();
      });

      it("says so and keeps the answers when the DELETE fails", async () => {
        stubApi({
          disclosures: { ...NO_DISCLOSURES, race: "asian" },
          overrides: { [`DELETE ${DISCLOSURES_URL}`]: () => new Response(null, { status: 500 }) },
        });
        await renderReady();

        fireEvent.click(screen.getByTestId("delete-disclosures-button"));
        fireEvent.click(screen.getByTestId("delete-disclosures-confirm-button"));

        await waitFor(() => {
          expect(screen.getByTestId("delete-disclosures-status")).toHaveTextContent(/NOT deleted/);
        });
        expect(screen.getByTestId("race-option-asian")).toBeChecked();
      });
    });

    // f92db7c fable review: with the confirmation open, Save stayed enabled
    // and "Yes, delete them" stayed enabled during a save, so a PUT and a
    // DELETE could race -- the page said "deleted", then redirected as a
    // successful save, and the server could end up holding either.
    describe("never concurrently with a save", () => {
      /**
       * Holds every PUT/DELETE open until released, and records whether a
       * save request (either PUT) and the DELETE were ever in flight at the
       * same moment. (A Save's own two PUTs overlapping each other is by design.)
       */
      function gateWrites(api: ReturnType<typeof stubApi>) {
        const gate = {
          inFlight: { save: 0, delete: 0 },
          overlapped: false,
          release: [] as (() => void)[],
        };
        for (const key of [
          `PUT ${PREFS_URL}`,
          `PUT ${DISCLOSURES_URL}`,
          `DELETE ${DISCLOSURES_URL}`,
        ]) {
          const [method] = key.split(" ");
          const real = (init: RequestInit | undefined): Response => {
            if (method === "DELETE") {
              api.state.disclosures = NO_DISCLOSURES;
              return new Response(null, { status: 204 });
            }
            const body = JSON.parse(init?.body as string);
            if (key.endsWith(DISCLOSURES_URL)) {
              api.state.disclosures = body;
              return jsonResponse(body);
            }
            api.state.prefs = body;
            api.state.configured = true;
            return jsonResponse({ ...body, configured: true });
          };
          const op = method === "DELETE" ? "delete" : "save";
          api.override(
            key,
            (init) =>
              new Promise<Response>((resolve) => {
                gate.inFlight[op] += 1;
                if (gate.inFlight.save > 0 && gate.inFlight.delete > 0) gate.overlapped = true;
                gate.release.push(() => {
                  gate.inFlight[op] -= 1;
                  resolve(real(init));
                });
              }),
          );
        }
        return gate;
      }

      async function releaseAll(gate: { release: (() => void)[] }) {
        while (gate.release.length > 0) gate.release.shift()?.();
        await waitFor(() => expect(gate.release).toHaveLength(0));
      }

      it("reviewer's repro: with the delete confirmation open, Save is disabled and sends nothing; the delete then goes through alone", async () => {
        const api = stubApi({ disclosures: { ...NO_DISCLOSURES, race: "asian" } });
        const gate = gateWrites(api);
        await renderReady();

        fireEvent.click(screen.getByTestId("gender-option-female"));
        fireEvent.click(screen.getByTestId("delete-disclosures-button"));
        expect(screen.getByTestId("delete-disclosures-confirm")).toBeInTheDocument();

        const save = screen.getByTestId("save-application-preferences-button");
        expect(save).toBeDisabled();
        clickSave();
        expect(api.calls("PUT", PREFS_URL)).toHaveLength(0);
        expect(api.calls("PUT", DISCLOSURES_URL)).toHaveLength(0);

        fireEvent.click(screen.getByTestId("delete-disclosures-confirm-button"));
        await waitFor(() => expect(api.calls("DELETE", DISCLOSURES_URL)).toHaveLength(1));
        // DELETE still pending: Save stays disabled.
        expect(screen.getByTestId("delete-disclosures-status")).toHaveTextContent(/Deleting/);
        expect(save).toBeDisabled();
        clickSave();
        expect(api.calls("PUT", PREFS_URL)).toHaveLength(0);

        await releaseAll(gate);
        await waitFor(() => {
          expect(screen.getByTestId("delete-disclosures-status")).toHaveTextContent(/were deleted/);
        });
        expect(save).not.toBeDisabled();
        expect(window.location.pathname).toBe("/application-preferences");
        expect(api.state.disclosures).toEqual(NO_DISCLOSURES);
        expect(gate.overlapped).toBe(false);
      });

      it("Cancel on the confirmation re-enables Save", async () => {
        stubApi({ disclosures: { ...NO_DISCLOSURES, race: "asian" } });
        await renderReady();

        fireEvent.click(screen.getByTestId("delete-disclosures-button"));
        expect(screen.getByTestId("save-application-preferences-button")).toBeDisabled();
        fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
        expect(screen.getByTestId("save-application-preferences-button")).not.toBeDisabled();
      });

      it("while a save is in flight, the delete control is disabled and no DELETE can be sent", async () => {
        const api = stubApi({ disclosures: { ...NO_DISCLOSURES, race: "asian" } });
        const gate = gateWrites(api);
        await renderReady();

        fireEvent.click(screen.getByTestId("gender-option-female"));
        clickSave();
        await waitFor(() => expect(api.calls("PUT", DISCLOSURES_URL)).toHaveLength(1));
        expect(api.calls("PUT", PREFS_URL)).toHaveLength(1);

        const deleteButton = screen.getByTestId("delete-disclosures-button");
        expect(deleteButton).toBeDisabled();
        fireEvent.click(deleteButton);
        expect(screen.queryByTestId("delete-disclosures-confirm")).not.toBeInTheDocument();
        expect(api.calls("DELETE", DISCLOSURES_URL)).toHaveLength(0);

        await releaseAll(gate);
        await waitFor(() => expect(window.location.pathname).toBe("/dashboard"));
        expect(api.calls("DELETE", DISCLOSURES_URL)).toHaveLength(0);
        expect(api.state.disclosures).toEqual({
          ...NO_DISCLOSURES,
          race: "asian",
          gender: "female",
        });
      });

      it("a save and a delete are never in flight at the same time, whatever is clicked", async () => {
        const api = stubApi({ disclosures: { ...NO_DISCLOSURES, race: "asian" } });
        const gate = gateWrites(api);
        await renderReady();
        fireEvent.click(screen.getByTestId("gender-option-female"));

        const clickIfPresent = (testId: string) => {
          const el = screen.queryByTestId(testId);
          if (el !== null) fireEvent.click(el);
        };
        // Hammer every control in both orders while requests are held open.
        for (const testId of [
          "delete-disclosures-button",
          "save-application-preferences-button",
          "delete-disclosures-confirm-button",
          "save-application-preferences-button",
          "delete-disclosures-button",
          "delete-disclosures-confirm-button",
        ]) {
          clickIfPresent(testId);
          await Promise.resolve();
        }

        const saves = api.calls("PUT", PREFS_URL).length;
        const deletes = api.calls("DELETE", DISCLOSURES_URL).length;
        expect(saves === 0 || deletes === 0).toBe(true);
        expect(saves + deletes).toBe(1);
        await releaseAll(gate);
        expect(gate.overlapped).toBe(false);
      });
    });
  });

  describe("LinkedIn/GitHub links (scheme checked before rendering)", () => {
    it("renders an http(s) URL as a link that opens safely in a new tab", async () => {
      stubApi({ prefs: FULL, configured: true });
      await renderReady();

      const link = screen.getByTestId("linkedinUrl-link");
      expect(link).toHaveAttribute("href", FULL.linkedinUrl);
      expect(link).toHaveAttribute("target", "_blank");
      expect(link).toHaveAttribute("rel", "noopener noreferrer");
      expect(screen.getByTestId("githubUrl-link")).toHaveAttribute("href", FULL.githubUrl);
    });

    it("never renders a stored javascript: URL as a link, even though the API returned it", async () => {
      stubApi({
        prefs: { ...FULL, linkedinUrl: "javascript:alert(1)", githubUrl: " JavaScript:alert(1)" },
        configured: true,
      });
      await renderReady();

      expect(screen.queryByTestId("linkedinUrl-link")).not.toBeInTheDocument();
      expect(screen.queryByTestId("githubUrl-link")).not.toBeInTheDocument();
      expect(document.querySelector('a[href^="javascript"]')).toBeNull();
      expect(document.querySelector('a[href*="alert"]')).toBeNull();
    });

    it("refuses to save a non-http(s) URL, without calling the API", async () => {
      const api = stubApi();
      await renderReady();

      setText("linkedinUrl-input", "javascript:alert(1)");
      expect(screen.queryByTestId("linkedinUrl-link")).not.toBeInTheDocument();
      clickSave();

      await waitFor(() => {
        expect(status()).toHaveTextContent(/LinkedIn URL must be a full web address/);
      });
      expect(api.calls("PUT", PREFS_URL)).toHaveLength(0);
      expect(window.location.pathname).toBe("/application-preferences");
    });
  });

  describe("save: redirect on every success (ticket 95b350a's pattern)", () => {
    it("redirects to the dashboard with replace, not push, after a first save", async () => {
      stubApi();
      await renderReady();
      const replaceSpy = vi.spyOn(window.history, "replaceState");
      const pushSpy = vi.spyOn(window.history, "pushState");

      clickSave();
      await waitFor(() => {
        expect(window.location.pathname).toBe("/dashboard");
      });
      expect(replaceSpy).toHaveBeenCalled();
      expect(pushSpy).not.toHaveBeenCalled();
      replaceSpy.mockRestore();
      pushSpy.mockRestore();
    });

    it("also redirects a returning (configured) user -- no first-save-only special case", async () => {
      stubApi({ prefs: FULL, configured: true });
      await renderReady();
      const replaceSpy = vi.spyOn(window.history, "replaceState");

      clickSave();
      await waitFor(() => {
        expect(window.location.pathname).toBe("/dashboard");
      });
      expect(replaceSpy).toHaveBeenCalled();
      replaceSpy.mockRestore();
    });
  });

  describe("save: no redirect, and an honest error, on failure", () => {
    it.each([
      ["a 500 server error", () => new Response(null, { status: 500 })],
      [
        "a 400 validation failure",
        () => jsonResponse({ error: "invalid_body", message: "bad", field: "email" }, 400),
      ],
    ])("on %s from the main PUT", async (_label, make) => {
      stubApi({ overrides: { [`PUT ${PREFS_URL}`]: make } });
      await renderReady();

      clickSave();
      await waitFor(() => {
        expect(status()).toHaveTextContent(/ApplyBot preferences were not saved/i);
      });
      expect(window.location.pathname).toBe("/application-preferences");
    });

    it("names the field the API rejected", async () => {
      stubApi({
        overrides: {
          [`PUT ${PREFS_URL}`]: () =>
            jsonResponse({ error: "invalid_body", message: "bad", field: "email" }, 400),
        },
      });
      await renderReady();

      clickSave();
      await waitFor(() => {
        expect(status()).toHaveTextContent(/"Email"/);
      });
    });

    it("on a network failure (fetch rejects)", async () => {
      stubApi();
      await renderReady();

      vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("Failed to fetch")));
      clickSave();

      await waitFor(() => {
        expect(status()).toHaveTextContent(/something went wrong/i);
      });
      expect(window.location.pathname).toBe("/application-preferences");
    });

    it.each([PREFS_URL, DISCLOSURES_URL])(
      "redirects to the splash page, NOT the dashboard, on a 401 from %s during save",
      async (url) => {
        stubApi({
          overrides: {
            [`PUT ${url}`]: () => jsonResponse({ error: "unauthenticated" }, 401),
          },
        });
        await renderReady();
        fireEvent.click(screen.getByTestId("gender-option-female"));

        clickSave();
        await waitFor(() => {
          expect(window.location.pathname).toBe("/");
        });
      },
    );

    it("client-side validation errors block the save without any request", async () => {
      const api = stubApi();
      await renderReady();

      setText("maxTravelPercent-input", "150");
      clickSave();

      await waitFor(() => {
        expect(status()).toHaveTextContent(/Not saved\..*from 0 to 100/);
      });
      expect(api.calls("PUT", PREFS_URL)).toHaveLength(0);
      expect(window.location.pathname).toBe("/application-preferences");
    });

    it("a skill with no rating blocks the save", async () => {
      const api = stubApi();
      await renderReady();

      fireEvent.click(screen.getByTestId("add-skill-button"));
      setText("skill-name-0", "Python");
      clickSave();

      await waitFor(() => {
        expect(status()).toHaveTextContent(/Give "Python" a rating/);
      });
      expect(api.calls("PUT", PREFS_URL)).toHaveLength(0);
    });

    it("choosing 'fixed amount' with no amount blocks the save, visibly, before any request", async () => {
      const api = stubApi();
      await renderReady();

      fireEvent.click(screen.getByTestId("salaryAsk-option-fixed_amount"));
      clickSave();

      await waitFor(() => {
        expect(status()).toHaveTextContent(/Fixed amount to ask for.*required/i);
      });
      expect(api.calls("PUT", PREFS_URL)).toHaveLength(0);
    });

    it("switching away from 'fixed amount' clears the amount input and never sends it", async () => {
      const api = stubApi({ prefs: FULL, configured: true }); // FULL: salaryAsk 'fixed_amount', 140000
      await renderReady();
      expect(screen.getByTestId("fixedSalaryAskUsd-input")).toHaveValue("140000");

      fireEvent.click(screen.getByTestId("salaryAsk-option-range_midpoint"));
      // The amount input disappears once a non-fixed option is chosen.
      expect(screen.queryByTestId("fixedSalaryAskUsd-input")).not.toBeInTheDocument();

      // Switching back to 'fixed amount' shows the input EMPTY, not the
      // stale 140000 -- this is the half the test's old name claimed but
      // never actually checked. Without the page's own clear-on-change
      // (not just fromForm's defensive null on save), this would still
      // read "140000" here.
      fireEvent.click(screen.getByTestId("salaryAsk-option-fixed_amount"));
      expect(screen.getByTestId("fixedSalaryAskUsd-input")).toHaveValue("");

      // Back to a savable, non-fixed choice.
      fireEvent.click(screen.getByTestId("salaryAsk-option-range_midpoint"));

      clickSave();
      await waitFor(() => {
        expect(window.location.pathname).toBe("/dashboard");
      });
      expect(JSON.parse(api.calls("PUT", PREFS_URL)[0].body as string)).toMatchObject({
        salaryAsk: "range_midpoint",
        fixedSalaryAskUsd: null,
      });
    });
  });

  describe("save: partial failure across the two independent PUTs", () => {
    it("main PUT succeeds, disclosures PUT fails: says exactly that, no redirect; retry finishes it", async () => {
      const api = stubApi({
        overrides: { [`PUT ${DISCLOSURES_URL}`]: () => new Response(null, { status: 500 }) },
      });
      await renderReady();
      fireEvent.click(screen.getByTestId("gender-option-female"));

      clickSave();
      await waitFor(() => {
        expect(status()).toHaveTextContent(
          /ApplyBot preferences were saved, but your voluntary disclosures were NOT/,
        );
      });
      expect(window.location.pathname).toBe("/application-preferences");
      expect(api.state.configured).toBe(true);

      // The disclosures endpoint recovers; Save again sends them again.
      api.override(`PUT ${DISCLOSURES_URL}`, (init) => {
        api.state.disclosures = JSON.parse(init?.body as string);
        return jsonResponse(api.state.disclosures);
      });
      clickSave();
      await waitFor(() => {
        expect(window.location.pathname).toBe("/dashboard");
      });
      expect(api.calls("PUT", DISCLOSURES_URL)).toHaveLength(2);
      expect(api.state.disclosures.gender).toBe("female");
    });

    it("disclosures PUT succeeds, main PUT fails: says exactly that; a retry does not re-send the saved disclosures", async () => {
      const api = stubApi({
        overrides: {
          [`PUT ${PREFS_URL}`]: () =>
            jsonResponse({ error: "invalid_body", message: "bad", field: "phone" }, 400),
        },
      });
      await renderReady();
      fireEvent.click(screen.getByTestId("pronouns-option-she_her"));

      clickSave();
      await waitFor(() => {
        expect(status()).toHaveTextContent(
          /voluntary disclosures were saved, but your other ApplyBot preferences were NOT/,
        );
      });
      expect(status()).toHaveTextContent(/"Phone"/);
      expect(window.location.pathname).toBe("/application-preferences");
      expect(api.state.disclosures.pronouns).toBe("she_her");

      api.override(`PUT ${PREFS_URL}`, (init) =>
        jsonResponse({ ...JSON.parse(init?.body as string), configured: true }),
      );
      clickSave();
      await waitFor(() => {
        expect(window.location.pathname).toBe("/dashboard");
      });
      expect(api.calls("PUT", DISCLOSURES_URL)).toHaveLength(1);
      expect(api.calls("PUT", PREFS_URL)).toHaveLength(2);
    });

    it("both fail: says nothing was saved", async () => {
      stubApi({
        overrides: {
          [`PUT ${PREFS_URL}`]: () => new Response(null, { status: 500 }),
          [`PUT ${DISCLOSURES_URL}`]: () => new Response(null, { status: 500 }),
        },
      });
      await renderReady();
      fireEvent.click(screen.getByTestId("gender-option-female"));

      clickSave();
      await waitFor(() => {
        expect(status()).toHaveTextContent(/Nothing was saved/);
      });
      expect(window.location.pathname).toBe("/application-preferences");
    });

    it("both fail: still names the field a 400 rejected", async () => {
      stubApi({
        overrides: {
          [`PUT ${PREFS_URL}`]: () =>
            jsonResponse({ error: "invalid_body", message: "bad", field: "phone" }, 400),
          [`PUT ${DISCLOSURES_URL}`]: () => new Response(null, { status: 500 }),
        },
      });
      await renderReady();
      fireEvent.click(screen.getByTestId("gender-option-female"));

      clickSave();
      await waitFor(() => {
        expect(status()).toHaveTextContent(/Nothing was saved/);
      });
      expect(status()).toHaveTextContent(/didn't accept "Phone"/);
    });

    it("a 400 naming an inherited Object key (e.g. constructor) falls back to the generic message", async () => {
      stubApi({
        overrides: {
          [`PUT ${PREFS_URL}`]: () =>
            jsonResponse({ error: "invalid_body", message: "bad", field: "constructor" }, 400),
        },
      });
      await renderReady();

      clickSave();
      await waitFor(() => {
        expect(status()).toHaveTextContent(/ApplyBot preferences were not saved/i);
      });
      expect(status()).toHaveTextContent(/Something went wrong/);
      expect(status()).not.toHaveTextContent(/didn't accept/);
    });
  });

  // f92db7c fable review: the API 400s any control character, and "A
  // friend\ntold me" in the textarea (or a pasted tab anywhere) came back
  // as an unexplained "It didn't accept ..." error.
  describe("save: line breaks and tabs are normalised, not rejected", () => {
    it("saves a multi-line 'how did you hear about us' and a tab-pasted city", async () => {
      // biome-ignore lint/suspicious/noControlCharactersInRegex: the API's own CONTROL_CHARACTER_PATTERN.
      const CONTROL = /[\u0000-\u001f\u007f]/;
      const api = stubApi();
      // Behave like the real API: a control character in any string is a 400.
      api.override(`PUT ${PREFS_URL}`, (init) => {
        const body = JSON.parse(init?.body as string) as Record<string, unknown>;
        for (const [field, value] of Object.entries(body)) {
          if (typeof value === "string" && CONTROL.test(value)) {
            return jsonResponse({ error: "invalid_body", message: "control", field }, 400);
          }
        }
        api.state.prefs = body as unknown as ApplicationPreferences;
        return jsonResponse({ ...body, configured: true });
      });
      await renderReady();

      setText("howDidYouHearAboutUs-input", "A friend\ntold me");
      setText("city-input", "Portland,\tOR");
      clickSave();

      await waitFor(() => {
        expect(window.location.pathname).toBe("/dashboard");
      });
      const [init] = api.calls("PUT", PREFS_URL);
      const sent = JSON.parse(init.body as string) as ApplicationPreferences;
      expect(sent.howDidYouHearAboutUs).toBe("A friend told me");
      expect(sent.city).toBe("Portland, OR");
    });
  });

  // Ticket 6a18ebe's audit of this page: everything else here already
  // used a real <label htmlFor> (TextInput), a <fieldset>/<legend> radio
  // group (ChoiceGroup), or an aria-label where no single piece of
  // visible text could serve as one (the skill name/rating row, for the
  // same "adjacent interactive sibling" reason as PreferencesPage's
  // resume checkbox). The one gap matching PreferencesPage's own ChipInput
  // gap: "AI tools you've used" was a plain <span>, not a <label>.
  describe("accessible labels (ticket 6a18ebe)", () => {
    it("the AI-tools chip input is reachable by its label", async () => {
      stubApi();
      await renderReady();

      expect(screen.getByLabelText("AI tools you've used")).toBe(
        screen.getByTestId("ai-tool-chip-input"),
      );
    });
  });
});
