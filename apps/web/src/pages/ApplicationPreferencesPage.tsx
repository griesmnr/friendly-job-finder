import {
  DISABILITY_STATUS_OPTIONS,
  type DisabilityStatusOption,
  GENDER_OPTIONS,
  type GenderOption,
  PRONOUN_OPTIONS,
  type PronounOption,
  RACE_OPTIONS,
  type RaceOption,
  SKILL_RATING_MAX,
  SKILL_RATING_MIN,
  type SalaryAsk,
  type SubmissionMode,
  VETERAN_STATUS_OPTIONS,
  type VeteranStatusOption,
  type VoluntaryDisclosures,
} from "@friendly-job-finder/shared";
import { type ReactNode, useEffect, useState } from "react";

import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import {
  type ApiFailure,
  deleteVoluntaryDisclosures,
  getApplicationPreferences,
  getVoluntaryDisclosures,
  saveApplicationPreferences,
  saveVoluntaryDisclosures,
} from "@/lib/api";
import {
  type ApplicationPreferencesForm,
  FIELD_LABELS,
  NO_DISCLOSURES,
  type TextField,
  disclosuresEqual,
  fromForm,
  hasAnyDisclosure,
  isSafeHttpUrl,
  newSkillRow,
  toForm,
} from "@/lib/applicationPreferencesForm";
import { Link, navigate } from "@/lib/router";
import { ChipInput } from "@/pages/PreferencesPage";

type LoadState = "loading" | "redirecting" | "error" | "ready";
type SaveState = "idle" | "saving" | "error";
type DeleteState = "idle" | "confirming" | "deleting" | "deleted" | "error";

// --------------------------------------------------------------------------
// Voluntary-disclosure option labels. `Record<Option, string>` makes the
// compiler reject a missing label if packages/shared ever adds an option,
// so every real option is always rendered. The order shown is the shared
// constants' order; "decline_to_answer" is the last entry of each list and
// is rendered exactly like every other option: same control, same style,
// never pre-selected (epic c02e645, Nicole's correction #3).
// --------------------------------------------------------------------------

const DECLINE_LABEL = "I don't wish to answer";

const RACE_LABELS: Record<RaceOption, string> = {
  american_indian_or_alaska_native: "American Indian or Alaska Native",
  asian: "Asian",
  black_or_african_american: "Black or African American",
  hispanic_or_latino: "Hispanic or Latino",
  native_hawaiian_or_other_pacific_islander: "Native Hawaiian or Other Pacific Islander",
  white: "White",
  two_or_more_races: "Two or more races",
  decline_to_answer: DECLINE_LABEL,
};

const GENDER_LABELS: Record<GenderOption, string> = {
  female: "Female",
  male: "Male",
  non_binary: "Non-binary",
  decline_to_answer: DECLINE_LABEL,
};

const VETERAN_LABELS: Record<VeteranStatusOption, string> = {
  protected_veteran: "I am a protected veteran",
  not_a_protected_veteran: "I am not a protected veteran",
  decline_to_answer: DECLINE_LABEL,
};

const DISABILITY_LABELS: Record<DisabilityStatusOption, string> = {
  has_disability: "Yes, I have a disability (or previously had one)",
  no_disability: "No, I don't have a disability",
  decline_to_answer: DECLINE_LABEL,
};

const PRONOUN_LABELS: Record<PronounOption, string> = {
  she_her: "she/her",
  he_him: "he/him",
  they_them: "they/them",
  decline_to_answer: DECLINE_LABEL,
};

const DISCLOSURE_FIELD_LABELS: Record<keyof VoluntaryDisclosures, string> = {
  race: "Race / ethnicity",
  gender: "Gender",
  veteranStatus: "Veteran status",
  disabilityStatus: "Disability status",
  pronouns: "Pronouns",
};

function options<T extends string>(
  values: readonly T[],
  labels: Record<T, string>,
): { value: T; label: string }[] {
  return values.map((value) => ({ value, label: labels[value] }));
}

/**
 * THE LABEL ON THE SECOND OPTION CHANGED ON 2027-01-01 (ticket 35b79cd),
 * BECAUSE THE BEHAVIOUR DID.
 *
 * It read "Submit the application on my behalf", and ApplyBot really did
 * press Submit. It now fills the form, HOLDS the page open on the dashboard
 * and waits for the user to press Submit themselves
 * (apps/api/src/applybot/submission/fill.ts's last line carries Nicole's
 * decision and the measurement behind it). Leaving the old label next to
 * the new behaviour is the single most expensive mistake this project has
 * made -- CLAUDE.md's rule 1, "A choice you put to her is only as good as
 * its label", which exists because an option labelled "Prepare, don't
 * submit" meant something else and she decided against it believing she had
 * decided for it.
 *
 * **WHAT IS STILL MISNAMED, AND IS NOT THIS TICKET'S TO RENAME: the stored
 * VALUE is still `submit_on_behalf`.** Renaming it is a migration, and
 * whether that mode should exist at all under any name is explicitly
 * Nicole's open question (`389767f`: "Whether `submit_on_behalf` survives
 * at all ... is NOT decided"), settled in step 4 along with retiring
 * `prep_only`. A reader of the database should treat the value as a
 * historical spelling and this label as what it does.
 */
const SUBMISSION_MODE_OPTIONS: { value: SubmissionMode; label: string }[] = [
  { value: "prep_only", label: "Prep the application, and let me submit it myself" },
  {
    value: "submit_on_behalf",
    label: "Fill the application in for me, and hold it open so I can press Submit",
  },
];

/** What to ask for when a posting shows a salary range, not just a single number. */
const SALARY_ASK_OPTIONS: { value: SalaryAsk; label: string }[] = [
  { value: "range_bottom", label: "The bottom of the posted range" },
  { value: "range_midpoint", label: "The midpoint of the posted range" },
  { value: "range_top", label: "The top of the posted range" },
  { value: "fixed_amount", label: "A fixed amount" },
];

const YES_NO_OPTIONS: { value: "yes" | "no"; label: string }[] = [
  { value: "yes", label: "Yes" },
  { value: "no", label: "No" },
];

const RATING_VALUES = Array.from({ length: SKILL_RATING_MAX - SKILL_RATING_MIN + 1 }, (_, index) =>
  String(SKILL_RATING_MIN + index),
);

/** While the delete confirmation is open or the DELETE is in flight, Save is unavailable. */
function deleteBlocksSave(state: DeleteState): boolean {
  return state === "confirming" || state === "deleting";
}

const GENERIC_RETRY = "Something went wrong. Mind trying again?";

/**
 * The label of the field a 400 named, or null. Object.hasOwn, not `in`, so
 * a field such as "constructor" never matches an inherited Object key.
 */
function rejectedFieldLabel(failure: ApiFailure, labels: Record<string, string>): string | null {
  if (
    failure.status === 400 &&
    failure.field !== undefined &&
    Object.hasOwn(labels, failure.field)
  ) {
    return labels[failure.field];
  }
  return null;
}

/** What to say about failed saves, naming every rejected field the API identified. */
function failureDetail(...failures: [ApiFailure, Record<string, string>][]): string {
  const named = failures
    .map(([failure, labels]) => rejectedFieldLabel(failure, labels))
    .filter((label): label is string => label !== null);
  if (named.length === 0) return GENERIC_RETRY;
  const quoted = named.map((label) => `"${label}"`).join(" or ");
  return `It didn't accept ${quoted}. Please check ${named.length === 1 ? "that answer" : "those answers"} and try again.`;
}

/**
 * Application preferences (ticket f92db7c, epic c02e645): the answers
 * ApplyBot uses when it looks at a job for you.
 *
 * REWRITTEN 2026-12-30 BY TICKET `fbf4c11`, WHICH IS ABOUT THIS COMMENT AS
 * MUCH AS ABOUT THE COPY. What stood here said ApplyBot "never types
 * anything into a page or submits anything", because ticket 4d41276's
 * `prepare_only`-for-every-destination table made that true. Nicole
 * reversed that posture on 2026-12-27 -- "I know it's a little risky, but I
 * still want them to apply and fill stuff out for me ... if they've
 * selected that I want it to submit, I'm hoping that it could still
 * submit" -- so the claim is now FALSE, and the disclosure that said it is
 * gone.
 *
 * THE RULE THAT REPLACES IT, because this copy had already been wrong in
 * conversation three times before it was wrong on screen: **the disclosure
 * describes what the USER'S OWN SETTING does, and never asserts a
 * build state.** "Right now ApplyBot never submits" was a build state
 * dressed as a product fact; it outlived the behaviour it described by
 * exactly one policy edit. What the section says instead is stable --
 * what each mode means, the flagging risk Nicole accepted in her own
 * words, the attestation and CAPTCHA pauses, and the one-attempt
 * boundary -- and none of it goes stale when a gate opens.
 * `ApplicationPreferencesPage.test.tsx` pins both halves: the true
 * sentences must be present, and the retired claims must not come back.
 *
 * Structurally mirrors PreferencesPage (search preferences): one page, all
 * fields, GET's 401 is the auth gate (redirects to "/"), and EVERY
 * successful save redirects to the dashboard with replace (ticket
 * 95b350a's pattern -- no first-save-only special case). A failed save
 * never redirects.
 *
 * TWO RESOURCES, TWO SAVES. Voluntary disclosures (race, gender, veteran,
 * disability, pronouns) live in their own table behind their own endpoint
 * (Nicole's decision on 048f161). Save always PUTs the main preferences
 * (that row's existence is the "configured" signal later tickets key off),
 * and PUTs the disclosures only if they differ from what was last loaded
 * or saved -- so a user who never touches that section never has a
 * disclosures row written for them. The two PUTs run in parallel and can
 * fail independently; the page only reports "saved" (i.e. redirects) when
 * every request it sent succeeded, and otherwise says exactly which part
 * was and was not saved. A part that did save becomes the new baseline, so
 * a retry does not re-send disclosures that already went through.
 *
 * Voluntary disclosures are genuine single-choice radio groups showing
 * every option, "I don't wish to answer" included as an ordinary option.
 * Nothing is pre-selected: an unanswered question shows no selection, and
 * "Clear answer" returns a question to unanswered (null), which the API
 * keeps distinct from declining. The same yes/no/unanswered treatment is
 * used for every nullable yes/no question, because the API's
 * null-vs-false distinction matters there too ("not answered" must never
 * be read as "No").
 *
 * "Delete my voluntary disclosures" calls the separate DELETE endpoint
 * immediately (after an inline confirmation), independent of Save, because
 * the point of the separate table is that a user can wipe just that data.
 */
export default function ApplicationPreferencesPage() {
  const [loadState, setLoadState] = useState<LoadState>("loading");
  const [saveState, setSaveState] = useState<SaveState>("idle");
  const [saveMessage, setSaveMessage] = useState<string | null>(null);
  const [deleteState, setDeleteState] = useState<DeleteState>("idle");

  const [form, setForm] = useState<ApplicationPreferencesForm | null>(null);
  const [disclosures, setDisclosures] = useState<VoluntaryDisclosures>(NO_DISCLOSURES);
  // What the server is known to hold for disclosures: the loaded value,
  // then whatever a successful PUT or DELETE returned.
  const [savedDisclosures, setSavedDisclosures] = useState<VoluntaryDisclosures>(NO_DISCLOSURES);

  useEffect(() => {
    let cancelled = false;

    async function load() {
      // Both must load. Showing blank disclosure radios because only that
      // GET failed would misrepresent what is stored.
      const [prefs, disc] = await Promise.all([
        getApplicationPreferences(),
        getVoluntaryDisclosures(),
      ]);
      if (cancelled) return;

      if (!prefs.ok || !disc.ok) {
        if ((!prefs.ok && prefs.status === 401) || (!disc.ok && disc.status === 401)) {
          // Replace, not push -- same as PreferencesPage's 401 redirect.
          setLoadState("redirecting");
          navigate("/", { replace: true });
          return;
        }
        setLoadState("error");
        return;
      }

      setForm(toForm(prefs.data));
      setDisclosures(disc.data);
      setSavedDisclosures(disc.data);
      setLoadState("ready");
    }

    load().catch(() => {
      if (!cancelled) setLoadState("error");
    });

    return () => {
      cancelled = true;
    };
  }, []);

  function update<K extends keyof ApplicationPreferencesForm>(
    key: K,
    value: ApplicationPreferencesForm[K],
  ) {
    setForm((current) => (current === null ? current : { ...current, [key]: value }));
  }

  function updateDisclosure<K extends keyof VoluntaryDisclosures>(
    key: K,
    value: VoluntaryDisclosures[K],
  ) {
    setDisclosures((current) => ({ ...current, [key]: value }));
    if (deleteState === "deleted" || deleteState === "error") setDeleteState("idle");
  }

  function redirectToSignIn() {
    setLoadState("redirecting");
    navigate("/", { replace: true });
  }

  async function handleSave() {
    // Save and delete-disclosures must never be in flight together: their
    // PUT and DELETE race on the server, and a DELETE that lands after the
    // PUT would leave the page claiming one outcome while the server holds
    // the other (f92db7c fable review). The buttons are disabled to match;
    // this guard is the backstop.
    if (form === null || saveState === "saving" || deleteBlocksSave(deleteState)) return;

    const parsed = fromForm(form);
    if (!parsed.ok) {
      setSaveState("error");
      setSaveMessage(`Not saved. ${parsed.message}`);
      return;
    }

    setSaveState("saving");
    setSaveMessage(null);

    const sendDisclosures = !disclosuresEqual(disclosures, savedDisclosures);
    try {
      const [prefsResult, discResult] = await Promise.all([
        saveApplicationPreferences(parsed.value),
        sendDisclosures ? saveVoluntaryDisclosures(disclosures) : Promise.resolve(null),
      ]);

      if (
        (!prefsResult.ok && prefsResult.status === 401) ||
        (discResult !== null && !discResult.ok && discResult.status === 401)
      ) {
        redirectToSignIn();
        return;
      }

      if (discResult?.ok) setSavedDisclosures(discResult.data);

      const discOk = discResult === null || discResult.ok;
      if (prefsResult.ok && discOk) {
        // Every successful save redirects (ticket 95b350a). Back to "idle"
        // first so the button is never stuck disabled -- same as
        // PreferencesPage.
        setSaveState("idle");
        navigate("/dashboard", { replace: true });
        return;
      }

      setSaveState("error");
      if (!prefsResult.ok && discResult !== null && !discResult.ok) {
        setSaveMessage(
          `Nothing was saved -- neither your ApplyBot preferences nor your voluntary disclosures. ${failureDetail(
            [prefsResult, FIELD_LABELS],
            [discResult, DISCLOSURE_FIELD_LABELS],
          )}`,
        );
      } else if (!prefsResult.ok && discResult?.ok) {
        setSaveMessage(
          `Your voluntary disclosures were saved, but your other ApplyBot preferences were NOT. ${failureDetail([prefsResult, FIELD_LABELS])}`,
        );
      } else if (!prefsResult.ok) {
        setSaveMessage(
          `Your ApplyBot preferences were not saved. ${failureDetail([prefsResult, FIELD_LABELS])}`,
        );
      } else if (discResult !== null && !discResult.ok) {
        setSaveMessage(
          `Your ApplyBot preferences were saved, but your voluntary disclosures were NOT. ${failureDetail([discResult, DISCLOSURE_FIELD_LABELS])}`,
        );
      }
    } catch {
      setSaveState("error");
      setSaveMessage(GENERIC_RETRY);
    }
  }

  async function handleDeleteDisclosures() {
    if (saveState === "saving" || deleteState === "deleting") return; // see handleSave
    setDeleteState("deleting");
    const result = await deleteVoluntaryDisclosures();
    if (!result.ok) {
      if (result.status === 401) {
        redirectToSignIn();
        return;
      }
      setDeleteState("error");
      return;
    }
    setDisclosures(NO_DISCLOSURES);
    setSavedDisclosures(NO_DISCLOSURES);
    setDeleteState("deleted");
  }

  if (
    loadState === "loading" ||
    loadState === "redirecting" ||
    (loadState === "ready" && form === null)
  ) {
    return (
      <main className="flex min-h-screen items-center justify-center bg-background text-foreground">
        <output className="text-sm text-muted-foreground">
          Loading your ApplyBot preferences...
        </output>
      </main>
    );
  }

  if (loadState === "error" || form === null) {
    return (
      <main className="flex min-h-screen flex-col items-center justify-center gap-2 bg-background px-4 text-center text-foreground">
        <p data-testid="application-preferences-error" className="text-muted-foreground">
          Something went wrong loading your ApplyBot preferences. Mind trying again?
        </p>
      </main>
    );
  }

  const saving = saveState === "saving";
  // Opening the delete confirmation (not just sending the DELETE) pauses
  // Save, and a save in flight disables the confirmation -- so a save and a
  // delete can never both be in flight from this page.
  const saveDisabled = saving || deleteBlocksSave(deleteState);
  const busy = saving || deleteState === "deleting";

  const textInput = (
    key: TextField,
    props: Omit<TextInputProps, "id" | "label" | "value" | "onChange"> = {},
  ) => (
    <TextInput
      id={key}
      label={FIELD_LABELS[key]}
      value={form[key]}
      onChange={(value) => update(key, value)}
      {...props}
    />
  );

  const yesNo = (
    key:
      | "authorizedToWorkInUs"
      | "requiresSponsorship"
      | "usCitizen"
      | "canStartImmediately"
      | "willingToRelocate"
      | "officeDaysOk"
      | "hasOutsideBusiness"
      | "hasNonCompete"
      | "hasGovernmentTiesOrConflicts",
    question: string,
  ) => (
    <ChoiceGroup
      name={key}
      legend={question}
      options={YES_NO_OPTIONS}
      value={form[key] === null ? null : form[key] ? "yes" : "no"}
      onChange={(value) => update(key, value === null ? null : value === "yes")}
    />
  );

  const checkbox = (
    key:
      | "optInNewsletters"
      | "optInJobAlerts"
      | "optInSms"
      | "optInWhatsapp"
      | "backgroundCheckConsent"
      | "resumeUploadConsent"
      | "resumeChoiceConsent",
    label: ReactNode,
  ) => (
    <label className="flex items-start gap-2 text-sm">
      <input
        type="checkbox"
        data-testid={`${key}-checkbox`}
        checked={form[key]}
        onChange={(event) => update(key, event.target.checked)}
        className="mt-0.5 h-4 w-4 rounded border-border"
      />
      <span>{label}</span>
    </label>
  );

  const integerInput = (
    key: "maxTravelPercent" | "minAnnualSalaryUsd" | "yearsOfExperience" | "fixedSalaryAskUsd",
    label: string,
    placeholder: string,
  ) => (
    <TextInput
      id={key}
      label={label}
      value={form[key]}
      onChange={(value) => update(key, value)}
      inputMode="numeric"
      placeholder={placeholder}
    />
  );

  return (
    <main className="min-h-screen bg-background px-4 py-16 text-foreground">
      <div className="mx-auto max-w-2xl">
        <div className="mb-10">
          <Link
            to="/"
            data-testid="back-to-dashboard-link"
            className="mb-1 inline-block text-sm font-medium text-muted-foreground underline-offset-4 hover:text-foreground hover:underline"
          >
            Back to dashboard
          </Link>
          <h1 className="text-3xl font-bold tracking-tight sm:text-4xl">ApplyBot preferences</h1>
          <p className="mt-2 text-lg text-muted-foreground">
            Your answers to the questions job applications usually ask. ApplyBot uses these when it
            looks at a job for you -- see "Submission mode" below for exactly how far it will take
            an application for you, and what that risks. Leave anything you'd rather not answer
            blank.
          </p>
        </div>

        <div className="flex flex-col gap-6">
          <Section
            title="Submission mode"
            description="How far you'd want an application taken for you."
          >
            <ChoiceGroup
              name="submissionMode"
              legend="When an application is ready"
              options={SUBMISSION_MODE_OPTIONS}
              value={form.submissionMode}
              onChange={(value) => {
                if (value !== null) update("submissionMode", value);
              }}
              clearable={false}
            />
            <div
              data-testid="submission-mode-disclosure"
              className="flex flex-col gap-2 text-sm text-muted-foreground"
            >
              <p>
                <strong className="text-foreground">
                  What you pick above is what ApplyBot does.
                </strong>{" "}
                Pick "Fill the application in for me" and ApplyBot opens the real job posting, types
                your answers into the real form, attaches your resume and then holds that page open
                on your dashboard, where you can look at everything it filled in and press Submit.
                The last press is yours, on a page you can see. Pick "Prep the application" and it
                reads the form, writes down every answer it would have given plus every question it
                couldn't answer, and types nothing into the page at all -- you apply yourself, in
                your own browser, using what it found.
              </p>
              <p>
                <strong className="text-foreground">
                  One box works differently, and only when ApplyBot is filling the form for you.
                </strong>{" "}
                Some applications have a location box that only accepts one of its own suggestions
                -- typing into it does nothing. To find out what it offers, ApplyBot types your
                saved location into it as a search, then stops and asks you which of the suggestions
                is right. It never picks one for you, even when there is only one, and the box
                empties itself afterwards, so the employer's form is left as it was found. If you
                picked "Prep the application", this doesn't happen at all.
              </p>
              <p>
                <strong className="text-foreground">
                  The risk, so you can weigh it rather than find it out afterwards.
                </strong>{" "}
                ApplyBot drives a real browser, from an address shared by everyone using ApplyBot.
                Every job site we've checked runs a check for automated traffic, and there's no way
                to know in advance whether a given visit will get flagged. If one is flagged, a real
                employer may treat that application differently from everyone else's. That is the
                trade you are making when you ask ApplyBot to fill a form for you; prepping avoids
                it, because nothing is ever typed into the page. Some sites only run that check at
                the moment an application is sent: on three applications to three different
                employers, a bot check ran the instant ApplyBot pressed Submit and no confirmation
                ever came back. Whether a person pressing Submit in this browser gets past that
                check is not something we know yet.
              </p>
              <p>
                <strong className="text-foreground">
                  What it will not do, whichever you pick.
                </strong>{" "}
                It will never tick "I have read and agree", or any other box where you confirm
                something -- you haven't read it, so it stops there, without filling in any of your
                answers, and you finish that whole application yourself, in your own browser. There
                is exactly one exception: a box that asks only whether you consent to a background
                check, and only when you have already ticked "I consent to background checks"
                further down this page. If that box bundles anything else into the same sentence --
                a drug screen, a credit check, contacting your current employer or your references
                -- or if you have left that question unanswered, ApplyBot stops and asks you
                instead. It also stops if a "prove you're human" check appears on screen. It won't
                act on USAJOBS at all, which needs a signed-in account before an application can
                even be started. And Submit is pressed at most once per application, ever: if
                ApplyBot can't tell whether a submission went through, it asks you instead of trying
                again.
              </p>
            </div>
          </Section>

          <Section title="Basics">
            <div className="grid gap-4 sm:grid-cols-3">
              {textInput("firstName", { autoComplete: "given-name" })}
              {textInput("middleName", { autoComplete: "additional-name" })}
              {textInput("lastName", { autoComplete: "family-name" })}
            </div>
            <div className="grid gap-4 sm:grid-cols-2">
              {textInput("email", { type: "email", autoComplete: "email" })}
              {textInput("phone", { type: "tel", autoComplete: "tel" })}
            </div>
            {textInput("city", { placeholder: "e.g. Portland, OR" })}
            {textInput("linkedinUrl", {
              type: "url",
              placeholder: "https://www.linkedin.com/in/...",
              after: <SafeLink testId="linkedinUrl-link" url={form.linkedinUrl} />,
            })}
            {textInput("githubUrl", {
              type: "url",
              placeholder: "https://github.com/...",
              after: <SafeLink testId="githubUrl-link" url={form.githubUrl} />,
            })}
          </Section>

          <Section title="Eligibility">
            {yesNo("authorizedToWorkInUs", "Are you legally authorized to work in the US?")}
            {yesNo(
              "requiresSponsorship",
              "Will you now or in the future require visa sponsorship?",
            )}
            {yesNo("usCitizen", "Are you a US citizen?")}
            {yesNo("canStartImmediately", "Can you start immediately?")}
          </Section>

          <Section title="Location">
            {textInput("currentLocation", { placeholder: "Where you live now" })}
            {yesNo("willingToRelocate", "Willing to relocate for a job?")}
            {yesNo("officeDaysOk", "OK with in-office days?")}
            {integerInput("maxTravelPercent", "Most travel you'll accept (%)", "e.g. 40")}
          </Section>

          <Section title="Pay">
            <ChoiceGroup
              name="salaryAsk"
              legend="When a salary range is posted, what should ApplyBot ask for?"
              options={SALARY_ASK_OPTIONS}
              value={form.salaryAsk}
              onChange={(value) => {
                update("salaryAsk", value);
                // Switching away from "fixed amount" clears the amount
                // coherently -- fromForm would also null it before
                // sending, but clearing it here too means the input
                // itself goes blank immediately, not just on save.
                if (value !== "fixed_amount") update("fixedSalaryAskUsd", "");
              }}
            />
            {form.salaryAsk === "fixed_amount" &&
              integerInput(
                "fixedSalaryAskUsd",
                "Ask for (annual salary, US dollars)",
                "e.g. 140000",
              )}
            {integerInput(
              "minAnnualSalaryUsd",
              "Never accept less than (annual salary, US dollars)",
              "e.g. 100000",
            )}
          </Section>

          <Section
            title="Voluntary disclosures"
            testId="voluntary-disclosures-card"
            description={
              <>
                Optional. Many US employers ask these on a voluntary self-identification form. Pick
                the answer you want given -- "{DECLINE_LABEL}" is one of the choices -- or leave a
                question unanswered. These are kept separately from your other preferences, and you
                can delete them at any time.
              </>
            }
          >
            <ChoiceGroup
              name="race"
              legend={DISCLOSURE_FIELD_LABELS.race}
              options={options(RACE_OPTIONS, RACE_LABELS)}
              value={disclosures.race}
              onChange={(value) => updateDisclosure("race", value)}
            />
            <ChoiceGroup
              name="gender"
              legend={DISCLOSURE_FIELD_LABELS.gender}
              options={options(GENDER_OPTIONS, GENDER_LABELS)}
              value={disclosures.gender}
              onChange={(value) => updateDisclosure("gender", value)}
            />
            <ChoiceGroup
              name="veteranStatus"
              legend={DISCLOSURE_FIELD_LABELS.veteranStatus}
              options={options(VETERAN_STATUS_OPTIONS, VETERAN_LABELS)}
              value={disclosures.veteranStatus}
              onChange={(value) => updateDisclosure("veteranStatus", value)}
            />
            <ChoiceGroup
              name="disabilityStatus"
              legend={DISCLOSURE_FIELD_LABELS.disabilityStatus}
              options={options(DISABILITY_STATUS_OPTIONS, DISABILITY_LABELS)}
              value={disclosures.disabilityStatus}
              onChange={(value) => updateDisclosure("disabilityStatus", value)}
            />
            <ChoiceGroup
              name="pronouns"
              legend={DISCLOSURE_FIELD_LABELS.pronouns}
              options={options(PRONOUN_OPTIONS, PRONOUN_LABELS)}
              value={disclosures.pronouns}
              onChange={(value) => updateDisclosure("pronouns", value)}
            />

            {hasAnyDisclosure(savedDisclosures) && deleteState !== "confirming" && (
              <div>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  data-testid="delete-disclosures-button"
                  disabled={busy}
                  onClick={() => setDeleteState("confirming")}
                >
                  Delete my voluntary disclosures
                </Button>
              </div>
            )}
            {deleteState === "confirming" && (
              <div
                data-testid="delete-disclosures-confirm"
                className="flex flex-col gap-3 rounded-md border border-border p-4 text-sm"
              >
                <p>
                  This permanently deletes your saved answers to these five questions, right now.
                  Your other ApplyBot preferences are not affected. Saving is paused until you
                  delete or cancel.
                </p>
                <div className="flex gap-2">
                  <Button
                    type="button"
                    size="sm"
                    data-testid="delete-disclosures-confirm-button"
                    disabled={saving}
                    onClick={handleDeleteDisclosures}
                  >
                    Yes, delete them
                  </Button>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    onClick={() => setDeleteState("idle")}
                  >
                    Cancel
                  </Button>
                </div>
              </div>
            )}
            <output data-testid="delete-disclosures-status" aria-live="polite" className="text-sm">
              {deleteState === "deleting" && "Deleting..."}
              {deleteState === "deleted" && "Your voluntary disclosures were deleted."}
              {deleteState === "error" &&
                "Your voluntary disclosures were NOT deleted. Mind trying again?"}
            </output>
          </Section>

          <Section
            title="Opt-ins"
            description='Your answer to the "Would you like to receive..." boxes on applications. Unchecked means No.'
          >
            {checkbox("optInNewsletters", "Newsletters")}
            {checkbox("optInJobAlerts", "Job alerts")}
            {checkbox("optInSms", "SMS messages")}
            {checkbox("optInWhatsapp", "WhatsApp messages")}
          </Section>

          <Section title="Background">
            {yesNo("hasOutsideBusiness", "Do you have an outside business or side employment?")}
            {yesNo("hasNonCompete", "Are you bound by a non-compete agreement?")}
            {yesNo(
              "hasGovernmentTiesOrConflicts",
              "Do you have any government ties or conflicts of interest?",
            )}
            {checkbox("backgroundCheckConsent", "I consent to background checks")}
          </Section>

          <Section title="Experience">
            {integerInput("yearsOfExperience", "Years of experience", "e.g. 12")}

            <fieldset className="flex flex-col gap-3" data-testid="skill-ratings">
              <legend className="mb-1 text-sm font-medium">
                Skill ratings ({SKILL_RATING_MIN}-{SKILL_RATING_MAX})
              </legend>
              <p data-testid="skills-honesty-note" className="text-sm text-muted-foreground">
                Only list skills you have actually used. These may later be given to employers as
                your own answers.
              </p>
              {form.skills.map((row, index) => (
                <div key={row.id} className="flex items-center gap-2">
                  <input
                    type="text"
                    aria-label={`Skill ${index + 1} name`}
                    data-testid={`skill-name-${index}`}
                    value={row.name}
                    placeholder="e.g. Python"
                    onChange={(event) =>
                      update(
                        "skills",
                        form.skills.map((r) =>
                          r.id === row.id ? { ...r, name: event.target.value } : r,
                        ),
                      )
                    }
                    className={INPUT_CLASS}
                  />
                  <select
                    aria-label={`Skill ${index + 1} rating`}
                    data-testid={`skill-rating-${index}`}
                    value={row.rating}
                    onChange={(event) =>
                      update(
                        "skills",
                        form.skills.map((r) =>
                          r.id === row.id ? { ...r, rating: event.target.value } : r,
                        ),
                      )
                    }
                    className="rounded-md border border-border bg-background px-2 py-2 text-sm"
                  >
                    <option value="">Rating</option>
                    {RATING_VALUES.map((value) => (
                      <option key={value} value={value}>
                        {value}
                      </option>
                    ))}
                  </select>
                  <button
                    type="button"
                    aria-label={`Remove ${row.name.trim() || `skill ${index + 1}`}`}
                    data-testid={`skill-remove-${index}`}
                    onClick={() =>
                      update(
                        "skills",
                        form.skills.filter((r) => r.id !== row.id),
                      )
                    }
                    className="rounded-md px-2 py-1 text-muted-foreground hover:bg-muted hover:text-foreground"
                  >
                    &times;
                  </button>
                </div>
              ))}
              <div>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  data-testid="add-skill-button"
                  onClick={() => update("skills", [...form.skills, newSkillRow()])}
                >
                  Add a skill
                </Button>
              </div>
            </fieldset>

            <div className="flex flex-col gap-1">
              {/*
                Ticket 6a18ebe: same gap as PreferencesPage's Cities/Job
                titles ChipInputs had -- this was a plain <span>, visually
                identical to a label but not programmatically one.
                ChipInput's draft input already carries
                id="ai-tool-chip-input" (derived from testIdPrefix), so
                htmlFor only needs to match that.

                No visual change: verified by reading layout, not by
                rendering in a browser. <span> and <label> are the same
                default display (inline), both become flex items (hence
                stacked, not inline) because their parent here is
                `flex flex-col gap-1`, and the className string passed is
                character-for-character unchanged ("text-sm font-medium")
                -- the same className already used on this page's other
                <label> elements (e.g. the `howDidYouHearAboutUs` label a
                few lines down, also inside `flex flex-col gap-1`), which
                render with no visual distinction from this one.
              */}
              <label htmlFor="ai-tool-chip-input" className="text-sm font-medium">
                AI tools you've used
              </label>
              <ChipInput
                values={form.aiToolsUsed}
                onChange={(values) => update("aiToolsUsed", values)}
                placeholder="Type a tool and press Enter"
                testIdPrefix="ai-tool"
              />
            </div>
          </Section>

          <Section title="Misc">
            <div className="flex flex-col gap-1">
              <label htmlFor="howDidYouHearAboutUs" className="text-sm font-medium">
                {FIELD_LABELS.howDidYouHearAboutUs}
              </label>
              <textarea
                id="howDidYouHearAboutUs"
                data-testid="howDidYouHearAboutUs-input"
                value={form.howDidYouHearAboutUs}
                onChange={(event) => update("howDidYouHearAboutUs", event.target.value)}
                rows={2}
                className={INPUT_CLASS}
              />
            </div>
            <div className="flex flex-col gap-1">
              {checkbox(
                "resumeUploadConsent",
                "I consent to you uploading my resume for me when applying.",
              )}
              <p data-testid="resume-consent-scope" className="pl-6 text-sm text-muted-foreground">
                This covers every resume you have uploaded here, including ones already uploaded --
                not just future ones. Uncheck it any time to withdraw it.
              </p>
            </div>
            {/*
              TICKET 17cb833 -- Nicole's own design, 2026-12-31: "we should
              explain ApplyBot's default behavior is to upload the highest
              scoring resume, including tailored ones that are often the
              highest score. If you don't like that default behavior, don't
              consent to us uploading a resume for you and choose which one
              you want each time."

              THE COPY IS THE FEATURE HERE AS MUCH AS THE BOX, because her
              design is "explain the default, then let them opt out of it" --
              a box whose default behaviour is not stated is the whole thing
              failing. Both paragraphs describe what THIS USER'S OWN SETTING
              does, never a build state, which is `fbf4c11`'s lesson: the
              sentences that ticket retired were all true of the build that
              shipped them and false one policy edit later. They are listed in
              this page's test file and deliberately not requoted here -- a
              JSX comment is NOT dropped by that test's source scan (it drops
              `//`, `/*` and `*`-prefixed lines, and these lines start with
              neither), so quoting a retired claim in this position fails the
              tripwire. Found by doing it.

              A SEPARATE SETTING FROM THE CONSENT ABOVE IT, and deliberately
              placed under it: that one decides whether a resume is attached
              at all, this one decides who picks which file. Nicole's
              sentence runs the two together ("don't consent to us uploading
              a resume for you AND choose which one you want each time"), so
              they read as one resume block -- but they are independent
              boxes, because unchecking the upload consent to get asked every
              time would also stop ApplyBot attaching anything.

              NO ORDERING, NO RANKING, NO PER-APPLICATION PREFERENCE. She
              named that as the trap in the same breath as the design, and
              excluded it.
            */}
            <div className="flex flex-col gap-1">
              {checkbox(
                "resumeChoiceConsent",
                "Let ApplyBot pick which resume to send, instead of asking me each time.",
              )}
              <div
                data-testid="resume-choice-consent-disclosure"
                className="flex flex-col gap-2 pl-6 text-sm text-muted-foreground"
              >
                <p>
                  <strong className="text-foreground">Leave this unticked and you choose.</strong>{" "}
                  Whenever an application asks for a resume and there is more than one to send,
                  ApplyBot stops and asks you which one -- every time, on every application. That is
                  what happens today and what happens if you never touch this box.
                </p>
                <p>
                  <strong className="text-foreground">
                    Tick it and ApplyBot picks the resume itself -- the highest-scoring one it has
                    for that job.
                  </strong>{" "}
                  Often that is the one tailored for that exact posting: a tailored resume is
                  compared against your others on its score, and it is frequently the highest.
                  Whether it then SENDS that file depends on the box above: with resume uploading
                  unticked, nothing is attached whatever you choose here, and an application whose
                  form requires a resume still stops for you. Two more things it will not do. If
                  none of your resumes has a score for that job there is no highest-scoring one, so
                  it asks you anyway. And if you have already told it which resume to send on a
                  particular application, that answer stands -- ticking this never swaps out a file
                  you picked yourself.
                </p>
              </div>
            </div>
          </Section>

          <div className="flex flex-wrap items-center gap-3">
            <Button
              data-testid="save-application-preferences-button"
              onClick={handleSave}
              disabled={saveDisabled}
            >
              {saveState === "saving" ? "Saving..." : "Save ApplyBot preferences"}
            </Button>
            <output
              data-testid="save-application-preferences-status"
              aria-live="polite"
              className="text-sm"
            >
              {saveState === "error" && saveMessage}
            </output>
          </div>
        </div>
      </div>
    </main>
  );
}

const INPUT_CLASS =
  "w-full rounded-md border border-border bg-background px-3 py-2 text-sm focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring";

function Section({
  title,
  description,
  testId,
  children,
}: {
  title: string;
  description?: ReactNode;
  testId?: string;
  children: ReactNode;
}) {
  return (
    <Card data-testid={testId}>
      <CardHeader>
        <CardTitle className="text-xl">{title}</CardTitle>
        {description !== undefined && <CardDescription>{description}</CardDescription>}
      </CardHeader>
      <CardContent className="flex flex-col gap-5">{children}</CardContent>
    </Card>
  );
}

interface TextInputProps {
  id: string;
  label: string;
  value: string;
  onChange: (value: string) => void;
  type?: "text" | "email" | "tel" | "url";
  inputMode?: "numeric";
  placeholder?: string;
  autoComplete?: string;
  /** Rendered under the input (e.g. a link preview). */
  after?: ReactNode;
}

function TextInput({
  id,
  label,
  value,
  onChange,
  type = "text",
  inputMode,
  placeholder,
  autoComplete,
  after,
}: TextInputProps) {
  return (
    <div className="flex flex-col gap-1">
      <label htmlFor={id} className="text-sm font-medium">
        {label}
      </label>
      <input
        id={id}
        type={type}
        data-testid={`${id}-input`}
        inputMode={inputMode}
        value={value}
        placeholder={placeholder}
        autoComplete={autoComplete}
        onChange={(event) => onChange(event.target.value)}
        className={INPUT_CLASS}
      />
      {after}
    </div>
  );
}

/**
 * "Open link" next to the LinkedIn/GitHub field, rendered ONLY when the
 * value is an absolute http(s) URL (isSafeHttpUrl). Anything else --
 * including a `javascript:` URL that somehow got stored -- renders no link
 * at all, so it can never become a clickable href (048f161 review note).
 */
function SafeLink({ url, testId }: { url: string; testId: string }) {
  if (!isSafeHttpUrl(url)) return null;
  return (
    <a
      href={url.trim()}
      target="_blank"
      rel="noopener noreferrer"
      data-testid={testId}
      className="self-start text-sm text-muted-foreground underline underline-offset-4 hover:text-foreground"
    >
      Open link
    </a>
  );
}

interface ChoiceGroupProps<T extends string> {
  name: string;
  legend: string;
  options: { value: T; label: string }[];
  /** null = not answered: no option is selected. */
  value: T | null;
  onChange: (value: T | null) => void;
  /** Whether to offer "Clear answer" (back to null). Default true. */
  clearable?: boolean;
}

/**
 * A single-choice question as a real radio group: every option visible,
 * every option equally selectable, none selected while `value` is null.
 * Radios cannot be unchecked by clicking, so a "Clear answer" button puts
 * the question back to unanswered.
 */
function ChoiceGroup<T extends string>({
  name,
  legend,
  options: choices,
  value,
  onChange,
  clearable = true,
}: ChoiceGroupProps<T>) {
  return (
    <fieldset data-testid={`${name}-group`}>
      <legend className="mb-2 text-sm font-medium">{legend}</legend>
      <div className="flex flex-col gap-1.5">
        {choices.map((choice) => (
          <label key={choice.value} className="flex items-center gap-2 text-sm">
            <input
              type="radio"
              name={name}
              value={choice.value}
              data-testid={`${name}-option-${choice.value}`}
              checked={value === choice.value}
              onChange={() => onChange(choice.value)}
              className="h-4 w-4 border-border"
            />
            {choice.label}
          </label>
        ))}
      </div>
      {clearable && value !== null && (
        <button
          type="button"
          data-testid={`${name}-clear`}
          onClick={() => onChange(null)}
          className="mt-2 text-xs text-muted-foreground underline underline-offset-4 hover:text-foreground"
        >
          Clear answer
        </button>
      )}
    </fieldset>
  );
}
