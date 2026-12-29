/**
 * Fixtures for ticket `faa49d9` (epic `7cb2f02`, "recruiter outreach") --
 * the pane-on-fixtures prototype. Every name, company and email body below
 * was made up for this ticket, not read from Nicole's mailbox,
 * `docx-samples/`, or `tracker-export-*.json` -- the hard constraint in the
 * ticket is that a fixture file for a feature whose whole subject is third
 * parties' names and addresses must not be the thing that commits a real
 * recruiter's details. If any of these five ever reads as a real person to
 * anyone, that is a coincidence, not a source.
 *
 * One correction on "made up": `marcusOyelaran`'s name was not freshly
 * invented -- it already exists, verbatim, in this repo's OWN synthetic
 * docx fixtures (`spikes/0641e62-docx-insertion/build-fixtures.mjs` and
 * `spikes/7506927-docx/build-fixtures.mjs`, both tracked source, both
 * pre-existing synthetic test data with no connection to any real person).
 * It was reused rather than invented, so "every name ... is INVENTED" was
 * overstated (adversarial review, this ticket). The privacy property the
 * ticket actually cares about still holds -- no real recruiter's identity
 * is committed anywhere in this file -- it just isn't because this one
 * name was freshly made up; it's because the source it came from was
 * already synthetic.
 *
 * This file has no network calls, no Gmail client, and nothing that reads
 * from the database -- the entire point of this child ticket is that the
 * pane is reachable and complete without any of that existing yet. The
 * search/classify/storage/send work is out of scope here on purpose (see
 * the epic's child-ticket breakdown); this is fixtures only.
 *
 * The five fixtures below are chosen to cover Nicole's four decisions on
 * the epic (comment `72c6b22`), each of which she asked to SEE rather than
 * take on faith:
 *
 *   1. In-house AND agency, visibly labelled (`danaWertheim` is in-house;
 *      the other four are agency).
 *   2. One where THEY wrote last and one where SHE wrote last, with
 *      different draft registers (`priyaChandrasekaran` and
 *      `danaWertheim` are "they wrote last, lightly acknowledge the gap";
 *      `marcusOyelaran` and `isabelFerreira` are "she wrote last, fresh
 *      check-in with no reference to being ignored"; `trevorBanks` is also
 *      "they wrote last", so the gap-acknowledging register appears
 *      alongside the scam flag too).
 *   3. A possible-scam flag, still listed and still drafted (`trevorBanks`
 *      -- flagged, but gets the same kind of draft as any other "they
 *      wrote last" contact, because the flag is advisory, never a filter).
 *   4. Every fixture carries the five displayed fields the ticket asks
 *      for: name, company, role discussed, how it ended, last contact
 *      date, and who wrote last.
 */

/** Whether the contact works for the hiring company directly, or for a staffing agency representing it. Overrides Duet's "discard in-house" rule (Nicole's decision #1, comment 72c6b22) -- here it is a displayed label, never a filter. */
export type RecruiterSource = "in_house" | "agency";

/** Who sent the most recent message in the thread -- selects which draft register is used (Nicole's decision #2), not just a sort key. */
export type RecruiterWroteLast = "them" | "me";

export interface RecruiterScamFlag {
  /** Shown next to the flag -- the specific heuristic that tripped, not a generic "this looks suspicious." */
  reason: string;
}

export interface RecruiterFixture {
  id: string;
  name: string;
  company: string;
  source: RecruiterSource;
  roleDiscussed: string;
  howItEnded: string;
  /** ISO date (yyyy-mm-dd), formatted for display by the pane. */
  lastContactDate: string;
  wroteLast: RecruiterWroteLast;
  /**
   * Null for the common case. When present, the contact is STILL listed
   * and STILL drafted (Nicole's decision #4) -- this is advisory only,
   * never a reason to hide anyone.
   */
  possibleScam: RecruiterScamFlag | null;
  /**
   * The drafted note, written once per fixture rather than generated from
   * a template -- this is a prototype of what the pane shows, not of the
   * drafting engine that will eventually write these. Register follows
   * `wroteLast`: a gap-acknowledging note when they wrote last and she let
   * it drop, a fresh check-in with no mention of being ignored when she
   * wrote last and they went quiet.
   */
  draft: string;
}

export const RECRUITER_OUTREACH_FIXTURES: RecruiterFixture[] = [
  {
    id: "priya-chandrasekaran",
    name: "Priya Chandrasekaran",
    company: "Beacon Talent Partners",
    source: "agency",
    roleDiscussed: "Senior Backend Engineer",
    howItEnded:
      "She sent over a few matching roles, I said I'd take a look, and then I never followed up.",
    lastContactDate: "2026-08-14",
    wroteLast: "them",
    possibleScam: null,
    draft: `Hi Priya,

Sorry for going quiet on this -- things got busy on my end and I never circled back. I'm still interested in backend roles like the ones you sent over.

Do you have anything new on your desk? Let me know if you find anything.

Thanks,
Nicole`,
  },
  {
    id: "marcus-oyelaran",
    name: "Marcus Oyelaran",
    company: "Ferro & Hale Staffing",
    source: "agency",
    roleDiscussed: "Platform Engineer (contract-to-hire)",
    howItEnded: "I followed up after a final-round interview and didn't hear back.",
    lastContactDate: "2026-09-02",
    wroteLast: "me",
    possibleScam: null,
    draft: `Hi Marcus,

Hope you've been well. Wanted to check in -- I'm still looking for a Platform Engineer role along the lines of what we discussed before.

Let me know if anything opens up that fits.

Thanks,
Nicole`,
  },
  {
    id: "dana-wertheim",
    name: "Dana Wertheim",
    company: "Solace Robotics",
    source: "in_house",
    roleDiscussed: "Full-Stack Engineer",
    howItEnded: "Made it to the final round, then the role was paused for budget reasons.",
    lastContactDate: "2026-07-20",
    wroteLast: "them",
    possibleScam: null,
    draft: `Hi Dana,

I know you let me know the Full-Stack Engineer role got paused for budget reasons, and I never followed up after that -- figured it was worth checking back in now.

Is that role (or anything similar) open again on your side? I really enjoyed the conversations we had.

Thanks,
Nicole`,
  },
  {
    id: "trevor-banks",
    name: "Trevor Banks",
    company: "NextStep Career Solutions",
    source: "agency",
    roleDiscussed: "Software Engineer II",
    howItEnded:
      'He reached out about a role, then suggested I pay for a "certified resume review" before he\'d submit me anywhere.',
    lastContactDate: "2026-10-05",
    wroteLast: "them",
    possibleScam: {
      reason:
        "Messaged from a personal email address, not a company domain, and pushed a paid resume-review service before offering to submit a resume anywhere.",
    },
    draft: `Hi Trevor,

Sorry for the delay getting back to you -- following up now. I won't be using the resume review service, but wanted to check whether there are any actual Software Engineer II roles you're working that would be a fit.

Let me know if you find anything.

Thanks,
Nicole`,
  },
  {
    id: "isabel-ferreira",
    name: "Isabel Ferreira",
    company: "Vantage Workforce Group",
    source: "agency",
    roleDiscussed: "DevOps Engineer",
    howItEnded: "She submitted me for two roles; both were filled internally before I interviewed.",
    lastContactDate: "2026-11-01",
    wroteLast: "me",
    possibleScam: null,
    draft: `Hi Isabel,

Hope things are going well on your end. Just checking in -- still looking for a DevOps Engineer role like the two you submitted me for.

Let me know if you find anything.

Thanks,
Nicole`,
  },
];
