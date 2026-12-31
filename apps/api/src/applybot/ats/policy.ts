import type { AtsVendor } from "./types.js";

/**
 * The destination policy TABLE (design §7.3). Ticket 4a812f0 (child #4)
 * shipped this seam with cautious defaults and deliberately no populated
 * table. Ticket 4d41276 (child #9) populated it with
 * `prepare_only`-for-everything. **Ticket `fbf4c11` (2026-12-27, recorded
 * here 2026-12-30) RETIRED that row**, on Nicole's own reversal:
 *
 *   "I know this is kind of going to go back on some stuff that I said
 *    before, because when you said before, I thought there was an issue
 *    with IPs, not PII, so I got confused. I know it's a little risky, but
 *    I still want them to apply and fill stuff out for me. I wanted to
 *    fill the form out, and if they've selected that I want it to submit,
 *    I'm hoping that it could still submit."
 *
 *     destinationPolicy(url, vendor) -> "automate" | "prepare_only" | "never"
 *
 * Consulted in `plan` step 2 -- before the form is read in detail and long
 * before anything is filled.
 *
 * ---------------------------------------------------------------------
 * THE TABLE TODAY
 * ---------------------------------------------------------------------
 *
 *   never      USAJOBS (login wall, §6.4); any destination whose terms we
 *              know prohibit automated submission; and anything that is
 *              not an http(s) page we could parse. UNCHANGED by fbf4c11
 *              and explicitly not in question -- we know of only USAJOBS,
 *              and a second entry waits for a second destination we
 *              actually know that about, not for symmetry.
 *   automate   EVERY OTHER http(s) DESTINATION. This is the default now,
 *              and it is the output of a decision rather than an absence
 *              of one.
 *   prepare_only  NOT RETURNED BY THIS FUNCTION ANY MORE. The value stays
 *              in the type because `applybot_jobs.plan` rows written
 *              before 2026-12-30 carry it, and because §6.3's record still
 *              has to be able to say which `prepare_only` applied -- but
 *              what prepares-only a job today is the USER'S OWN SETTING
 *              (`prep_only`, §5.5's union) or a pause, never this table.
 *
 * ---------------------------------------------------------------------
 * THE REASONING THAT IS BEING RETIRED, KEPT RATHER THAN DELETED
 * ---------------------------------------------------------------------
 *
 * What stood here until 2026-12-30 said, in substance:
 *
 *   - `prepare_only` for every vendor with an adapter (Greenhouse, Lever,
 *     Ashby) AND every vendor without one, "because §2.2 measured an
 *     invisible bot check on ALL THREE of the ATSes we checked";
 *   - `AUTOMATE_ALLOWLIST` empty, "deliberately so, and this is the output
 *     of a decision, not an omission";
 *   - and therefore, as a product fact: **"ApplyBot does not submit
 *     anything to anyone."**
 *
 * **The evidence behind that is not wrong; the CONCLUSION drawn from it was
 * not Nicole's.** §2.2 still says every ATS measured ships a bot check and
 * that whether it will CHALLENGE is not knowable in advance. What changed
 * is who gets to price that risk. The PM read the evidence as "therefore
 * never submit", presented the PII argument (§5.5's structural point) to
 * her as the primary reason, and she chose an option labelled "Prepare,
 * don't submit" believing it meant "fills the form, stops before submit".
 * It did not. When she was told what it actually meant she reversed it in
 * one sentence, naming the risk and accepting it:
 *
 *   "I know it's a little risky, but I still want them to apply and fill
 *    stuff out for me."
 *
 * **So do not re-derive the old posture from the old evidence.** The bot
 * check is still there, a flagged visit may still mean a real employer
 * treats that application differently from everyone else's, and it is still
 * not knowable in advance which visit gets flagged. All three are now
 * DISCLOSED to the user (apps/web/src/pages/ApplicationPreferencesPage.tsx)
 * rather than decided on their behalf here. Re-adding a blanket
 * `prepare_only` row would be overturning her decision, not restoring a
 * default.
 *
 * `AUTOMATE_ALLOWLIST` is GONE, and that is the shape of the change. An
 * allowlist whose purpose was to be empty cannot express "submission is the
 * default and refusal is the exception" -- inverting it is the whole point,
 * so the refusal list (`NEVER_HOST_SUFFIXES`) is the only per-host table
 * left. A destination Nicole decides to refuse is one entry there.
 *
 * ---------------------------------------------------------------------
 * WHAT THIS FUNCTION IS *NOT* THE GATE FOR, read this before concluding
 * that flipping it switched anything on
 * ---------------------------------------------------------------------
 *
 * `permissionFor` (../submission/plan.ts) checks four things in order, and
 * this table is only the third:
 *
 *   1. the user's own `submission_mode` -- `prep_only` still gets `{ plan }`
 *      and cannot fill or submit, which is Nicole's "respect what the user
 *      selected", not "always submit";
 *   2. whether a `submit` step exists at all (it does, 98c9697);
 *   3. THIS TABLE;
 *   4. `userPresence`, which Nicole's 2026-12-29 decision ("Only when
 *      you're there") made a precondition of typing at all.
 *
 * **(4) IS OPEN AS OF 2026-12-31 (`ca53c77`) AND THIS COMMENT NO LONGER
 * WITHHOLDS ANYTHING.** What stood here said a `submit_on_behalf` job "gets
 * past (1), (2) and (3) and stops at (4)", because `userPresence`'s
 * production value was the hard-coded constant `"absent"`. It is now read
 * per job from the row's own `origin` (ticket `a492791`): Nicole decided
 * presence is the user's own gesture, and a row put on this queue by a
 * press of "Apply with ApplyBot" clears (4) too, so ApplyBot fills the form
 * and presses Submit. **A row put there by `scripts/applybot-enqueue.ts`,
 * the operator CLI, still stops at (4)** -- this comment said "every row on
 * this queue was put there by a press", which was one row-class too
 * generous and is what `a492791` exists to have fixed. Read `NEVER_HOST_SUFFIXES`
 * below as the live refusal it now is rather than as one of several things
 * standing in the way. §6.3's visible-CAPTCHA pause
 * and §7.4's legal-attestation pause then still apply on top, and the
 * write-once `submit_attempted_at` trigger (migration `1798700000000`,
 * `ENABLE ALWAYS`) still allows at most one submit attempt per
 * application -- a guarantee this decision makes MORE important, not less.
 */
export type DestinationPolicy = "automate" | "prepare_only" | "never";

export interface DestinationDecision {
  policy: DestinationPolicy;
  /** Why, in a sentence the dashboard could show a user verbatim. */
  reason: string;
}

/**
 * Hosts that are `never`, and the only populated rows in this file -- and
 * since fbf4c11 the only per-host table of any kind. Matched on the
 * registrable suffix so a subdomain cannot step around it.
 */
const NEVER_HOST_SUFFIXES: readonly { suffix: string; reason: string }[] = [
  {
    suffix: "usajobs.gov",
    reason:
      "USAJOBS requires a signed-in account before an application can be started (design §6.4), so an automated run cannot reach the form at all.",
  },
];

export function destinationPolicy(rawUrl: string, vendor: AtsVendor | null): DestinationDecision {
  let host: string;
  try {
    const url = new URL(rawUrl);
    // Only http(s) reaches a form. A `file:`, `data:` or `about:` URL
    // parses perfectly well and is not a destination -- and `about:blank`
    // in particular is what a page reads as before anything has loaded.
    if (url.protocol !== "http:" && url.protocol !== "https:") {
      return {
        policy: "never",
        reason: `ApplyBot will not act on a ${url.protocol} destination; applications are http(s) pages.`,
      };
    }
    host = url.hostname.toLowerCase();
  } catch {
    // A destination we cannot even parse is not one we automate.
    return {
      policy: "never",
      reason: `ApplyBot could not read ${JSON.stringify(rawUrl)} as a URL, so it will not act on it.`,
    };
  }

  for (const entry of NEVER_HOST_SUFFIXES) {
    if (host === entry.suffix || host.endsWith(`.${entry.suffix}`)) {
      return { policy: "never", reason: entry.reason };
    }
  }

  // EVERYTHING ELSE AUTOMATES (Nicole, 2026-12-27 -- see this file's
  // header). The two branches below differ only in the sentence the
  // dashboard shows, which is the same thing the retired `prepare_only`
  // rows differed in: whether we recognise the system well enough to say
  // something specific about it. Neither withholds anything any more.
  if (vendor === null) {
    return {
      policy: "automate",
      reason:
        "ApplyBot does not recognise this application system, so it works from the form in front of it -- and it may not be able to tell afterwards whether the application went through, in which case it asks you.",
    };
  }

  return {
    policy: "automate",
    reason:
      "ApplyBot knows this application system and will do what your submission-mode setting says. Every application system it has measured also runs a check for automated traffic, and there is no way to know in advance whether a given visit gets flagged.",
  };
}
