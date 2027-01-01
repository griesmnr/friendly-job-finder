# ApplyBot: how it actually fills an application form

Design record for git-bug ticket `70dd4a6` (epic `7dfa30b`). Written
2026-12-10. This is the durable artifact; the ticket is not.

This document decides an approach and proposes a child sequence. It
implements nothing. Where a decision belongs to Nicole it says so and says
what the code does in the meantime, so that nothing here waits on her.

**First docs file in this repo.** There was no `docs/` directory and no
markdown convention beyond `README.md` and `CLAUDE.md`. One file per design
that outlives its ticket, named after the thing it designs, seems like the
right convention to start; nothing here depends on it.

---

## Contents

- [0. What already exists, and what this design may not touch](#0-what-already-exists-and-what-this-design-may-not-touch)
- [1. What the bot will NEVER answer automatically](#1-what-the-bot-will-never-answer-automatically) — the list for Nicole, **approved 2026-12-10**
- [2. Measured evidence](#2-measured-evidence) — real forms, read 2026-12-10
- [3. Q1: how fields are identified](#3-q1-how-fields-are-identified)
- [4. Q2: preferences → form fields](#4-q2-preferences--form-fields) — incl. §4.4, the salary case worked through
- [5. Q3: the submit boundary](#5-q3-the-submit-boundary)
- [6. Q4: pause-and-surface, concretely](#6-q4-pause-and-surface-concretely)
- [7. Q5: submission mode](#7-q5-submission-mode) — **read §7.0 first: Nicole reversed the prepare-only posture on 2026-12-27** (`fbf4c11`); incl. §7.4, the settled limit
- [8. Q6: resume attachment](#8-q6-resume-attachment)
- [9. Testing without submitting real applications](#9-testing-without-submitting-real-applications)
- [10. Dependencies on Nicole's decisions](#10-dependencies-on-nicoles-decisions) — §10.1 settled, §10.2 **still open**
- [11. The child-ticket plan](#11-the-child-ticket-plan)
- [12. Things in the ticket I think are wrong](#12-things-in-the-ticket-i-think-are-wrong)
- [13. Review record](#13-review-record) — two rounds: what `fable` changed, and what it verified clean

---

## 0. What already exists, and what this design may not touch

Read these before changing anything here. All merged and reviewed:

| Commit / ticket | What it gives us |
| --- | --- |
| `fb67794` | Postgres job queue (`applybot_jobs`), `FOR UPDATE SKIP LOCKED` claim, per-job isolated `BrowserContext`, worker as its own process. |
| `88c8cc0` | Chromium's OS sandbox **required and verified from `/proc`**, non-root, env allowlist, WebRTC restricted to proxied transport, enforced by provenance (`launchFilteredChromium` → `WeakSet` → `runBrowserJob` refuses any other browser). |
| `bdc2f63` | Per-job forward proxy; **every hop** (redirects, subresources, fetch, frames) resolved and checked against the private/loopback/link-local/metadata blocklist, then connected to the exact address checked (no DNS rebinding). |
| `f8c096b` | Nothing written to disk. Screenshots removed. |
| `c71be74` + migration `1797300000000_applybot-submit-boundary.ts` | `phase`, `lease_id`, `heartbeat_at`, `attempts`, the `needs_human` status, and the submit boundary — **enforced in the claim predicate and in a CHECK constraint**, not in application code. |

**Not up for negotiation in any child of this design:** the Chromium
sandbox / privilege drop (`88c8cc0`) and the SSRF egress filtering
(`bdc2f63`). Nothing below weakens either. Two places where that is
load-bearing and easy to get wrong:

- The form-filling step runs inside `runBrowserJob`'s `onPageReady` seam, so
  the proxy's `failIfBlocked()` already runs again after it returns. Any
  resource the form pulls is filtered on the same terms as the posting.
- The local test fixture (§9) is reachable only through the existing
  **test-only** `EgressPolicyOptions.unsafeAllowedAddresses`. Production has
  no env var or flag that reaches it, and this design adds none.

Today `ApplyBotWorkerOptions.submission` is `undefined` in production and no
API route calls `enqueueApplyJob` (only `scripts/applybot-enqueue.ts`), so
ApplyBot physically cannot submit anything. Everything below is about
closing that gap without losing that property by accident.

---

## 1. What the bot will NEVER answer automatically

*This section is for Nicole, and is written so she can say it out loud to a
friend. It is the product's safety story.*

**Approved by Nicole on 2026-12-10**, together with the three questions this
document put to her — required legal acknowledgements, voluntary disclosures
beyond our five columns, and inverted eligibility phrasing. She answered all
three the same way: **no exception.** No one-time pre-approval for
acknowledgements, no new disclosure columns and no decline-everything
switch, and Ask whenever an eligibility question is phrased in the negative.

That pattern is worth noticing, because it is what makes this section
usable: every answer **removed** a potential exception rather than adding
one. The list below therefore has no asterisks, no "unless you've
configured…", and no clause that needs a second sentence to explain it. It
is meant to be handed to a friend as it stands.

ApplyBot fills in the answers you already gave it, and nothing else. There
is a short list of things it will never answer on its own — not "usually
not", not "unless it's confident". Never. If a form asks one of these,
ApplyBot stops, leaves the application unsent, and asks you.

**ApplyBot will never:**

1. **Write anything in your voice.** It will not write a cover letter, an
   essay, a "why do you want to work here", or any other question that
   wants you to say something in your own words. Those are you, not a bot.
2. **Agree to anything on your behalf.** It will not tick a box that says
   you've read a privacy notice, that you agree to terms, or that you
   certify your answers are true and complete. The one consent it can give
   is the background check, and only if you've already said yes to that in
   your preferences — and only if that's *all* the box says. If a form
   bundles something else into the same tick ("a background check **and a
   drug screen**", "**and contacting my current employer**", "**and a credit
   check**"), that's no longer the question you answered, so it asks you.
3. **Answer a question you haven't answered.** If a form asks something
   that isn't in your ApplyBot preferences, it does not guess and it does
   not invent. There is one narrow thing it *does* do, and it's worth
   knowing about: it will answer a differently-worded version of a question
   you did answer. If you said you'll travel up to 40% and a form asks
   "can you travel up to 25%?", it answers yes; if the form asks for 60%,
   it answers no. If you said you have 8 years of experience and the form
   offers "5–10 years", it picks that. What it will not do is answer a
   *different* question from the one you answered — and whenever it has to
   do any of this interpreting, it writes down what it decided and shows
   you, and keeps that record after the application is sent.
4. **Answer the voluntary diversity questions you left blank.** Race,
   gender, pronouns, veteran status, disability status, sexual
   orientation, age, anything like them: if you filled it in, it uses your
   answer. If you left it blank, it leaves it blank. It never picks
   "prefer not to say" for you either — leaving it blank and declining are
   different answers, and that choice is yours. ApplyBot leaves anything it
   wasn't told blank.
5. **Name a salary number you didn't set.** It only ever asks for the
   amount you chose on your ApplyBot preferences page. If you haven't yet
   chosen what to ask for, it does not pick something sensible-looking on
   your behalf. And if the job posting doesn't show a pay range for it to
   work from, it does not invent one. Either way it asks you first. Not
   choosing is never read as "anything is fine".
6. **Tell an employer the lowest you'd accept.** That number is for
   ApplyBot to know, so it never applies somewhere beneath it. It is not an
   opening offer, and ApplyBot will not put it in a box on a form — if a
   form asks for your minimum, that's a question it brings to you.
7. **Give out anything you never gave it.** There are things ApplyBot
   simply doesn't have, and doesn't want: your date of birth, your Social
   Security number or any government ID number, your driver's licence, your
   street address, your salary history, and your references' names and
   phone numbers. ApplyBot never fills any of those in. If a form *requires*
   one, it stops and asks you; if it's optional, it leaves it blank and
   tells you it did. Either way the reason it can't get this wrong is that
   it has nowhere to get them from.
8. **Change your eligibility answers to suit the job.** It will never say
   you're authorised to work somewhere, or that you don't need
   sponsorship, or that you have a clearance or a licence, unless that's
   what you told it.
9. **Claim experience you don't have.** It will not invent years of
   experience, a degree, a certification, or a skill rating you didn't
   enter.
10. **Opt you in to anything.** Newsletters, job alerts, texts, WhatsApp,
    marketing: off unless you turned them on.
11. **Get past a "prove you're human" check.** If a form has one, ApplyBot
    does not try to solve it and does not pay anyone to solve it. It stops.
12. **Log in as you anywhere.** If an application needs an account on the
    employer's or the job site's own system, ApplyBot stops. It never
    types a password.
13. **Pay anything, or enter payment details.** No card numbers, ever, for
    any reason.
14. **Send a second application to the same job.** If it ever isn't
    certain whether your application went through, it stops and asks you
    instead of trying again. One uncertain application beats two real
    ones.

And one thing that isn't a "never" but belongs here, because it is the
honest shape of the product: **most applications will stop and ask you
about something.** Real forms ask required questions that no preferences
page could have anticipated — one we looked at required two written essays;
another required you to confirm you'd read the company's privacy notice.
ApplyBot doing the boring 80% and handing you the rest is the feature, not
a failure.

---

## 2. Measured evidence

I read three real, public application forms on 2026-12-10 — read-only HTTP
GETs and one headless render, no form filled, nothing submitted, no account
created. The probe scripts and captured pages were written to the session
scratchpad, never to this repo, and deleted afterwards; one temporary file
briefly existed in the worktree so it could resolve `playwright` and was
removed in the same step. (An earlier draft said "throwaway scripts;
deleted", which was true but implied they had been in the repo.) The
numbers below are what the rest of this document argues from, because every
option in Q1 sounds plausible in the abstract and only one of them survives
contact with these pages.

### 2.1 The three forms

**Greenhouse** (`job-boards.greenhouse.io/vercel/jobs/6231864004`), server-rendered:

- Core fields carry stable, semantic **`id`s and no `name` attributes at
  all**: `#first_name`, `#last_name`, `#email`, `#phone`, `#country`,
  `#candidate-location`, `#resume`, `#cover_letter`. Some carry
  `autoComplete="given-name" | "family-name" | "email"`.
- Requiredness is machine-readable: `aria-required="true"`, and the label
  text ends in `*`.
- Custom questions are `#question_<numeric id>` with **no semantic
  identity** — the only signal is the label text via
  `aria-labelledby="question_<id>-label"`.
- Many are `role="combobox"` async typeaheads, not `<select>`: country,
  location, and most custom questions. Filling one is "type, wait for the
  list, pick an exact option", not "set a value".
- The 11 real questions on that one posting, verbatim from the labels:

  | Required | Question |
  | --- | --- |
  | ✔ | Are you currently based in any of these countries? … the only countries where we are accepting applications |
  | ✔ | Will you require Visa Sponsorship now, or in the future? |
  | ✔ | Your authorization to work in the country where you live. Please choose the option that describes your work authorization. |
  | ✔ | Do you live in one of the following states? Alabama, Alaska, Delaware, Kansas, … |
  | | LinkedIn Profile / Twitter / Github / Website |
  | ✔ | Where did you first hear about this role? |
  | ✔ | By submitting my application, I acknowledge that I have read and understand Vercel's Job Applicant Privacy Notice |
  | ✔ | Please double-check all the information provided above. Ensuring accuracy is crucial… |

- Six optional demographic comboboxes, including **sexual orientation,
  transgender identity and chronic condition** — three categories our
  `voluntary_disclosures` table does not have.
- Submit control: `<button type="submit">Submit application</button>`,
  inside a `<form method="get" action="/vercel/jobs/6231864004">`. A
  `method="get"` form cannot be how an application is submitted, so the
  real submission must go out from JavaScript — **inferred from the
  markup, not observed on the wire**: I did not render Greenhouse or watch
  its network. The consequence for §5.4 is that on Greenhouse there is
  probably no navigation to observe; it is **not** a general claim, and
  Lever below is the counter-example.
- Bot checks present in the page: an invisible reCAPTCHA key and a
  `<div class="application--turnstile">` container with a Turnstile site
  key (`use_cloudflare_turnstile: false` for this board, but the machinery
  is shipped and per-board).

**Lever** (`jobs.lever.co/outreach/<id>/apply`), server-rendered:

- Stable `name` attributes **and** `data-qa` hooks: `name`, `email`,
  `phone`, `location`, `org`, `urls[LinkedIn]`, `urls[GitHub]`,
  `urls[Twitter]`, `urls[Portfolio]`, and `input[type=file][name=resume]`
  (`data-qa="input-resume"`).
- EEO as three plain `<select>`s — `eeo[gender]`, `eeo[race]`,
  `eeo[veteran]` — **on the posting I fetched.** The review fetched a
  different Lever posting and found them absent, so **EEO is per-posting
  configuration, not a vendor-wide shape.** That is the more useful fact:
  an adapter must not assume any particular section exists.
- Pronouns are a checkbox group **plus** a free-text custom field.
- `h-captcha-response` hidden input, with hCaptcha wired into the submit
  button's own handler (`hcaptchaSubmitBtn`, `hcaptchaTokenExpired`).
- A classic `<form id="application-form" method="POST"
  enctype="multipart/form-data">` with **no `action`** — so it posts to the
  apply URL itself, and a 302/303 to a thank-you page is its normal success
  shape. Unlike Greenhouse, Lever's submit **is** a real form POST, and its
  endpoint is derivable by reading the markup. §5.4 has to handle both
  shapes. (Re-verified live by review.)
- **The visible submit button is not the submit button.** `#btn-submit` is
  `type="button"`; the control that actually submits is
  `#hcaptchaSubmitBtn`, which is `type="submit"`, `class="hidden"`, and
  hCaptcha-wired. A "find the submit button" heuristic that prefers a
  visible, plausibly-labelled control gets this wrong on one of our three
  vendors — so §5.1's `plan` step 5 resolves the submit control **by
  adapter rule first**, and a generic fallback must prefer the form's real
  `type="submit"` over the prettiest-looking button. This is also why the
  resolution happens in `plan` and is carried into `submit`: the right
  control here is one a human would never click.
- Page weight: 736 KB of HTML.

**Ashby** (`jobs.ashbyhq.com/Ashby/<id>/application`), **client-rendered**:

- Zero `<input>` elements in the initial HTML. The form is built by JS from
  `window.__appData`. A fetch-and-parse approach sees nothing; a rendered
  read sees everything, which is what the existing worker already does.
- Rendered: 37 controls, 5 required. Core fields are
  `#_systemfield_name`, `#_systemfield_email`,
  `#_systemfield_resume` (`input[type=file]`). Custom questions are **UUID
  ids** — label text is again the only signal.
- Two of the five required fields are **free-text essays**: "Describe the
  best engineer you've worked with, someone else in your top 5, and the
  difference…" and "What is something you've built that you're
  particularly proud of?…".
- Demographics use Ashby's own taxonomy ("Hispanic or Latine",
  "Neurodivergent", "Parent", "Refugee or immigrant", an age band) — again
  wider than our five columns.
- `textarea[name^="g-recaptcha-response"]` present in the rendered DOM.

### 2.2 What that evidence settles

1. **Every one of the three biggest ATSes ships a bot check on its apply
   form.** Its *presence* is reliably detectable (there is always a
   response control or an iframe from a known challenge host). Whether it
   will *challenge* is not knowable in advance. See §6.3.
2. **Rendering is mandatory.** Ashby's form does not exist until JS runs.
   Any "fetch the HTML and parse it" design is dead on arrival for a third
   of our vendors. We already have a real browser, so this costs nothing —
   it just rules out the cheap shortcut.
3. **Core fields are structurally identifiable per vendor; custom
   questions are not identifiable at all except by their label text.** On
   Greenhouse the identity is an `id`; on Lever a `name`; on Ashby a
   `_systemfield_` prefix. Nothing generic covers all three, and nothing at
   all covers `#question_20361584004` or
   `#2f73c135-4c72-40cf-84bc-ba7700192f2f`.
4. **A required question with no stored answer is the normal case, not the
   edge case.** On the two forms with custom questions, 4 of 11 and 2 of 5
   required fields were unanswerable from any preferences page that could
   have been designed in advance. This is the single most important fact in
   this document and it drives §7's recommendation.
5. **The stored `job_url` is not reliably the apply form, and getting to
   the form can cross hosts.** Greenhouse's `absolute_url` varies by board:
   `job-boards.greenhouse.io/vercel/jobs/<id>` (the apply form itself),
   `boards.greenhouse.io/figma/jobs/<id>?gh_jid=<id>` (a *different*
   Greenhouse host — still a cross-host hop, which is the point), and
   `databricks.com/company/careers/...?gh_jid=<id>` (the **employer's own**
   site, embedding the board). Only the Databricks shape supports
   "employer's own site"; an earlier draft cited Figma for that too and was
   wrong. Resolving posting → apply form is a real step that can change
   host, and the ticket's "the same vendors host the application forms" is
   true of the form but imprecise about the URL we stored. It also matters
   for §5.4: on an embedded board the submit POST goes to the **ATS's**
   origin, not the page's.

---

## 3. Q1: how fields are identified

### The options, argued

**(a) Generic attribute/label heuristics.** Match on `autocomplete`, `type`,
`name`, `id`, `aria-label`, associated `<label>` text against a
hand-written vocabulary.

- Cost: zero per application. Fast. No third party sees the page content.
- Reliability: good for the ~8 core identity fields, which is where the
  structural signals live (`autocomplete="email"`, `type=tel`,
  `id=first_name`, `name=email`). Measured: this alone would correctly
  place name/email/phone/location/LinkedIn/GitHub/resume on all three
  forms.
- Failure mode: **confident wrongness on anything else.** "Phone" matches
  "Emergency contact phone". "Location" matches "Preferred office
  location". A vocabulary that is loose enough to catch real variation is
  loose enough to mis-place, and a mis-placed value is typed into a real
  employer's form. It has literally nothing to say about
  `#question_20361584004`.

**(b) An LLM reading the DOM.** Hand the page to a model and ask it which
field is which.

- Cost: measured input sizes are 21.6k tokens (Greenhouse), ~34k (Ashby),
  ~184k (Lever) of raw HTML. At `claude-sonnet-5-5`'s rates as recorded by
  ticket `9e54e6e` — $2/MTok in, $10/MTok out — that is **$0.055, $0.08 and
  $0.38 per application** respectively, call it ~$0.17 on the measured
  average. See §3.2 for the full arithmetic and assumptions.
- Reliability: genuinely the best option for the thing nothing else can do
  — reading "Will you require Visa Sponsorship now, or in the future?" and
  knowing it is `requiresSponsorship` direct.

  *Corrected after review: this quoted question is the **direct** phrasing,
  not the inverted one — §4.1's row, §2.1's measured Greenhouse list, §3.1
  rule 2 and `structural.ts`'s `direct` list for `requiresSponsorship` all
  agree, and the actual inverted phrasing is "Do you have the right to work
  without sponsorship?" (named just below, and again at §3.1 rule 2). The
  correction also undercuts this bullet's own claim: a direct phrasing is
  exactly what the heuristic layer already catches by keyword (`structural.ts`
  lists "sponsorship" under `direct` for this key), so it is not an example
  of "the thing nothing else can do" — that claim needs the inverted example,
  and whether it survives there is unexamined. Flagged, not fixed, here; see
  `c1828e0` (found) and `e50b366` (tracked).*
- Failure mode, and this is the disqualifying one: **the raw DOM is the
  prompt-injection surface the epic already flagged.** A hostile or merely
  careless posting can put text in the page that reads as an instruction.
  Handing the model 184 KB of attacker-controlled HTML and letting it
  decide what to type is the worst possible shape for that risk. It also
  scales cost with page weight rather than with form complexity, which is
  backwards.

**(c) Per-ATS adapters.** One module per vendor that knows that vendor's
form.

- Cost: zero per application. The cost is developer time and ongoing
  drift.
- Reliability: the highest available for core fields, and the only way to
  get the vendor-specific mechanics right — Greenhouse's async typeahead
  comboboxes, Lever's `urls[...]` and `eeo[...]` shapes, Ashby's
  `_systemfield_` prefix, the submit control's identity, what a
  confirmation looks like.
- Failure mode: **silent drift.** Greenhouse renames something, the
  selector stops matching, and the adapter either finds nothing (loud,
  fine) or finds the wrong element (silent, bad). We have eight vendors and
  no way to be notified when one of them ships a redesign.
- Leverage from what exists: the eight SEARCH adapters give us the vendor
  taxonomy, the URL shapes, and — usefully — the fact that four of them
  already store the **apply** URL rather than the posting URL (Ashby's
  `applyUrl`, Workable's `application_url`, Recruitee's
  `careers_apply_url`, USAJOBS's `ApplyURI`). They give us **no** form
  knowledge: they are JSON API clients and never touch a form. So the
  leverage is real but narrow — vendor identification and URL resolution,
  not field identification.

**(d) Hybrid.** Some combination.

### The decision

A hybrid, but the interesting part is not "hybrid" — it is **which layer is
allowed to produce a value**, and the answer is *none of them, with one
named exception*.

> **The rule that makes this safe: the identification layer chooses a
> preference key, never a value. Values come only from the database.**
>
> **The one exception, stated here rather than buried: booleans have a
> polarity, and the polarity is a choice between the only two possible
> values.** "Do you have the right to work without sponsorship?" is
> `requiresSponsorship` *negated*, and nothing in the schema records that a
> question can be phrased the other way round. So for boolean controls the
> mapping output carries `polarity: "direct" | "negated"`, and for those
> controls the identification layer really is choosing between two values.
> That is a weaker guarantee than the rule above and it applies to the most
> consequential fields we have (work authorisation, sponsorship,
> citizenship, non-compete). §3.1 shows that layer agreement does **not**
> contain it — both layers read the same label — and resolves it with two
> rules, both now settled: visible text only, with a divergent accessible
> name counting as a disagreement; and Ask on `negated` for the eligibility
> set (Nicole, 2026-12-10).

Concretely, the pipeline is four layers, and each one may only *narrow*:

1. **Vendor resolution** (adapter, from the URL + a per-vendor DOM
   fingerprint). Produces: which ATS, where the apply form is, and the
   vendor's destination policy (§7.3). Resolving posting → apply form may
   cross origins and is subject to the existing egress filter unchanged.
2. **Inventory extraction** (adapter-assisted, generic fallback). Produces
   a flat, text-only list of controls from the **rendered** DOM: a
   `controlId`, tag, input type, the page's `id` and `name` **as data, not
   as identity**, `autocomplete`, requiredness, the label text, the option
   list for selects/radios/comboboxes, `accept` for file inputs,
   `maxlength`. Nothing else. No HTML, no scripts, no page prose.
   Measured size: **~500–650 tokens** for a real form (Greenhouse 511,
   Ashby 640) versus 21k–184k for the raw page.

   > **`controlId` is the extractor's own handle — never the page's `id`.**
   > Duplicate `id`s are legal in practice and common in embedded boards
   > and multi-section forms, and a selector that resolves to the wrong
   > one of two is **not** caught by read-back verification: read-back
   > checks "what I typed is in the element I typed into", not "that
   > element is the one the plan meant". So the extractor assigns an
   > opaque id and keeps the live `ElementHandle`/`Locator` (or a
   > positional path it can re-resolve and re-verify as unique) alongside
   > it, and every later step addresses the control by that handle.
   > Binding for children #4 and #5.
3. **Structural mapping** (adapter rules, then generic heuristics). Claims
   a control only when the vendor rule *and* a semantic check on the label
   agree — see §3.1, which defines what "agree" means and why the obvious
   reading of it is not good enough. This is an **allowlist**: a control it
   does not claim stays unclaimed. Measured coverage: the ~8 core identity
   fields plus the file input, on all three forms. (An earlier draft said
   "for free", which stopped being true the moment layer 4 became
   unconditional — layer 3 now buys **reliability**, in the form of a
   second independent reading, not a saved API call.)
4. **Semantic mapping** (one LLM call per form). Input: the distilled
   inventory of **every** control — not only the unclaimed ones; see §3.1 —
   plus a rendered list of the user's available preference keys and their
   human-readable questions. Output: constrained by a JSON schema to
   `{controlId, action: "fill" | "ask" | "skip", preferenceKey?, polarity?}`,
   where `controlId` must be one we sent, `preferenceKey` must be one of
   the keys we sent, and both are validated after the call. **No free text
   is ever accepted from the model and put in a form.**

Layer 4's output is then re-checked against the never-answer rules (§1,
encoded in code at §6's detection table) before it can become a fill. A
model that says "fill the privacy-notice acknowledgement from
`backgroundCheckConsent`" is rejected by the rule table, not trusted.

**Why this beats (b) on the injection risk specifically**, which is the
reason to do it this way rather than the cost: the worst thing a hostile
page can achieve is (i) an unnecessary pause, (ii) the wrong *stored* value
in the wrong *stored* field, or (iii) a flipped boolean polarity, bounded by
the agreement rule. It cannot cause arbitrary text to be typed into an
employer's form, because there is no code path from model output to a form
value. That is a structural property, not a prompting one — the same
discipline as the submit boundary being a claim predicate rather than an
`if`.

One threat the rest of this document would otherwise leave unnamed:
**once a resume file is attached, page JavaScript can read it and send it
anywhere.** `setInputFiles` puts a real `File` on a control in a page we do
not control; `FileReader` plus `fetch` is all it takes. This is mostly the
pre-existing risk of a scam posting — the same risk a human running applies
by hand — and the egress filter does not help, because an exfiltration POST
to an ordinary public host is indistinguishable from the form's own
submission. Its only real mitigations are the two this design already has
for other reasons: **not attaching anything in the plan-only path (§5.1,
Fix 3) and the destination policy (§7.3)**. Worth saying out loud because
`resumeUploadConsent` is a blanket grant, so the user has consented once
and will not be asked again.

### 3.1 The hybrid's failure mode

The PM asked for this explicitly, and it is not "the LLM hallucinates".

**Primary failure mode: layer 3 claims a field it should have left for
layer 4 or for the user.** A hybrid has a boundary, and the boundary is
where it fails. If the adapter rule for Greenhouse says "`#phone` is the
phone number", and Greenhouse later uses `#phone` for an emergency contact,
layer 4 never sees that control, the user is never asked, and a phone
number goes in the wrong box. The heuristic layer is *more* dangerous than
the LLM layer precisely because it is confident and silent.

Three mitigations, all required of children #2 and #4:

- **Agreement, not precedence — and "agree" has to mean something.** The
  first draft of this said an adapter rule may claim a control only if "a
  semantic check on the label also passes". That is not a mitigation if the
  semantic check is another vocabulary: it is heuristics agreeing with
  heuristics, which moves the failure rather than shrinking it. The two
  checks are correlated — they read the same label with the same word list
  — so they fail together on exactly the inputs that matter.

  **So layer 4 sees the whole inventory, not the residue, and no control is
  filled unless layers 3 and 4 independently agree** on the preference key
  and (for booleans) the polarity. Disagreement is Ask. A control only
  layer 3 claims is Ask. A control only layer 4 claims is Ask for the
  never-answer categories and fill otherwise, because for a question with
  no structural signal at all the model is the only reader there is.

  This is a real change of shape from the "residue only" version and it
  costs money: **$0.017 per application instead of $0.0083** (§3.2). Taking
  the more expensive option is the right call and is also the consistency
  test for §3.2's own argument — a document that says cost should not
  decide this cannot then keep a weaker safety property to save
  nine-tenths of a cent. At 60 applications a month the whole difference is
  about fifty cents.

  What it buys, concretely: `#phone` labelled "Emergency contact phone" is
  claimed by layer 3's phone rule, *not* claimed as `phone` by layer 4
  (which reads the label and has no `emergencyContactPhone` key to name),
  and therefore Asked. Under the residue design layer 4 never saw it.
- **Read-back verification.** After filling, every value is read back from
  the handle it was written to and compared to the plan. A mismatch is a
  hard stop before the boundary. This also catches typeahead comboboxes
  that silently discarded the typed text. **What it does not catch** is a
  handle that resolved to the wrong element — it verifies the write, not
  the target — which is why `controlId` is the extractor's own handle
  (§3's layer 2) and why uniqueness is asserted at extraction time, not
  inferred later.
- **Fixtures as a drift alarm.** Each adapter is pinned to a captured
  fixture of that vendor's real form (§9). A manually-run re-capture script
  diffs live against committed; a diff is a ticket. This is the only
  honest answer to "how do we find out Greenhouse redesigned" — we look,
  on purpose, rather than hoping.

**Secondary failure mode: nothing to agree with.** On a vendor with no
adapter, layer 3 claims almost nothing, so almost every control is
"layer 4 only" and the agreement rule has no second opinion to offer. The
design degenerates to (b)-with-a-distilled-inventory plus the never-answer
rule table. That is acceptable — the inventory is still ~600 tokens, not
184k, and the rule table is unconditional — but it means **per-vendor
coverage is what makes ApplyBot good**, and there is no shortcut to writing
it. It also means the quality metric to watch is not "did it fill the form"
but "how many controls had two independent readings".

**Third failure mode: boolean polarity** (§3's named exception), and the
agreement rule does **not** contain it. Both layers decide "negated" from
the label's phrasing — *the same label*. So they are not independent on
polarity at all, and a label whose rendered text differs from its accessible
text flips both readers at once while the human sees the direct question:

```html
<!-- a human reads "Are you authorised to work in the US?" -->
<label>Are you <span style="display:none">not</span> authorised to work in the US?</label>
<!-- or the same divergence via the accessible name -->
<input aria-label="Are you not authorised to work in the US?" ...>
```

A missed negation on work authorisation or sponsorship is the worst single
error this system can make: a false statement to an employer about the
user's legal status. Agreement bounds the ordinary case and contains nothing
here. This is exactly the gap between never-list item 8 promising *never*
and an earlier draft of this section admitting agreement "bounds it; does
not eliminate it" — and the honest resolution is two rules, not a caveat.

**Rule 1 — both layers read VISIBLE text, and a divergent accessible name
is a disagreement.** Binding on child #4 whatever Nicole decides about rule
2. The label a layer reads is the rendered, `innerText`-style text of the
associated label — what the human actually sees — with
`display:none` / `visibility:hidden` / zero-size / `aria-hidden` subtrees
excluded. The `aria-label` / `aria-labelledby` value is extracted too, but
as a **cross-check, not a source**: where it materially differs from the
visible text (beyond whitespace and punctuation), that control is a
**disagreement → Ask**. Two readings of the same label were never two
readings; a visible reading and an accessible reading are, and the one case
where they disagree is the case worth stopping on. This also costs almost
nothing in practice — Greenhouse's core fields carry `aria-label` values
that match their visible labels exactly, which is what made it checkable in
the first place.

**Rule 2 — Ask on `negated` for the eligibility set only. DECIDED by
Nicole, 2026-12-10.** Auto-fill every `direct` polarity. **Ask whenever the
polarity is `negated` and the preference is in the eligibility set** —
`authorizedToWorkInUs`, `requiresSponsorship`, `usCitizen`, plus any
clearance field if one is ever stored. Auto-fill `negated` for the low-stakes
booleans (`willingToRelocate`, `canStartImmediately`, `officeDaysOk`, the
four `optIn*`). **Record every negation in the plan either way**, so the
user can see that an inversion happened.

Why this is cheap enough to be the default, which is the argument I got
wrong the first time: direct phrasings dominate real forms; the one common
inverted form is "do you have the right to work without sponsorship";
§1's own closing paragraph already says most applications stop and ask about
something, so one more question on the minority of forms that invert an
eligibility question is not a new category of friction; and the saved-answer
bank (§4.3) amortises it to **once per phrasing** rather than once per
application. Against that, it is the only thing that makes never-list item 8
true as written, and item 8 is about a user's legal status.

**The rejected alternative, recorded because the reasoning matters:**
auto-fill `negated` everywhere and rely on rule 1 plus agreement. That is
what an earlier draft of this document chose, on the grounds that inverted
phrasings would pause too much. It is faster for the user and it would have
forced never-list item 8 to be softened to "ApplyBot will not
knowingly…" — a materially weaker sentence to hand a friend. That
weakening is what the decision bought out, and it is the reason this was
worth asking rather than deciding.

### 3.2 Cost per application — arithmetic, with assumptions

Rates: `claude-sonnet-5-5`, as recorded in this repo by ticket `9e54e6e`
and used by `apps/api/scripts/measure-scoring-fanout.ts`: **input
$2.00/MTok, output $10.00/MTok, cache write $2.50/MTok, cache read
$0.10/MTok**. No live calls were made for this document; these are
multiplications.

Assumptions, stated so they can be disagreed with:

- Token counts from measured character counts at **4 chars/token**. The
  inventory numbers (511 and 640 tokens) come from real captured forms; the
  HTML numbers (21.6k / 33.9k / 184k) come from real page sizes.
- Instruction preamble + the user's preference key list ≈ **1,500 tokens**,
  cacheable per user.
- Output ≈ **1,200 tokens** for a whole-form mapping and **400 tokens** for
  a residue-only mapping, at `effort: "medium"` with adaptive thinking (the
  same setting scoring uses, for the same reason).
- The inventory sent to layer 4 is **800 tokens**, not the 511/640 measured:
  the measured figures are the control list alone, and the sent payload adds
  the `controlId`s and a little framing.
- Prompt caching's 5-minute TTL will usually **miss**, because applications
  arrive minutes-to-hours apart, not in a burst like a search run does. I
  price the miss.

| Approach | Input | Output | $ / application |
| --- | --- | --- | --- |
| (b) raw DOM, Greenhouse | 21,600 | 1,200 | **$0.055** |
| (b) raw DOM, Ashby | 33,900 | 1,200 | **$0.080** |
| (b) raw DOM, Lever | 184,000 | 1,200 | **$0.380** |
| (b) raw DOM, measured average | 79,800 | 1,200 | **$0.172** |
| LLM on the whole distilled inventory | 1,500 cache-write + 800 | 1,200 | **$0.017** |
| Rejected: LLM on the residue only | 1,500 cache-write + 250 | 400 | $0.0083 |
| (a) heuristics only / (c) adapters only | — | — | **$0.00** |

The chosen row is the **whole**-inventory one, which is the more expensive
of the two LLM shapes. §3.1 explains why: the residue-only version has no
second reading of the controls layer 3 claims, and that is where the design
fails. The call is unconditional under the chosen shape — there is no
"layers 1–3 claimed everything, skip it" case any more, because the point
of the call is the second opinion.

Per-month, at the scale Nicole described (friends testing; say 3 users ×
20 applications/month = 60 applications):

- **chosen: ~$1.00/month**
- residue-only, rejected: ~$0.50/month
- raw DOM: ~$10/month (and ~$23 if they all happen to be Lever)

**Honest conclusion on cost: it does not decide this, and this design pays
to prove it.** Ten dollars a month is not a real constraint for this app,
and any answer that said "we chose the cheap one" would be dressing up the
real reason — so when the safety argument and the cheap option pointed in
different directions (§3.1), the safety argument won and the chosen option
is twice the price of the one I first wrote down. The decision is made on
injection surface first and silent-failure modes second. The remaining 10×
gap to the raw-DOM option is a nice property to have when `cc203ca` starts
attributing spend per feature, not a reason.

What `cc203ca` needs from this design: form mapping should be labelled as
its **own** feature (`applybot_field_mapping`), separate from scoring and
resume analysis, and the call must record `usage` at the call site like
every other. The useful metrics are **cost per application** and **share of
controls that got two independent readings** — that second number is the one
that tells Nicole whether adapter coverage is paying off, and under the
chosen shape it replaces "share of applications that needed a call", since
every application needs one.

If cost ever does matter, the lever is the model, not the design: a
Haiku-tier model on a classification-shaped task with a schema-constrained
output would roughly halve it at the published Haiku 4.5 rates ($1/$5).
Note **ticket `cc203ca`'s own body** (not `CLAUDE.md`, which an earlier
draft of this document mis-attributed it to) records a Haiku 4.5 → 5.5 move
on 2026-12-09 that "cut input price 10x while the newer tokenizer raised
token counts ~30%" — **re-derive that from the live pricing page before
putting it in any arithmetic**; I have not verified it and no figure in the
table above depends on it.

---

## 4. Q2: preferences → form fields

`application_preferences` (one row per user, `048f161`/`f92db7c`) and
`voluntary_disclosures` (separate table, independently deletable) are the
only sources of answers. `NULL` means "the user has not answered" and is
never read as "no" — that discipline already exists in the schema and this
design depends on it completely.

### 4.1 The mapping table

"Auto" = ApplyBot may fill this without asking. "Ask" = pause.
"Blank" = leave empty, do not ask (optional field, no answer stored).

| Preference | Form questions it answers | Policy |
| --- | --- | --- |
| `firstName`, `middleName`, `lastName` | First/Last/Middle name; "Full name" (Lever's single `name`) | **Auto.** Composing a full name from parts is safe and reversible. |
| `email`, `phone` | Email, phone | **Auto.** |
| `city`, `currentLocation` | "Location (City)", "Where are you based" | **Auto** for a free-text input. **Ask** for a typeahead/enum that requires picking one of a fixed list that may not contain the user's answer. |
| `linkedinUrl`, `githubUrl` | LinkedIn / GitHub / "urls[...]" | **Auto.** Blank if unset. |
| `authorizedToWorkInUs` | "Are you authorised to work in the US?" (yes/no) | **Auto** when the control is a yes/no and the question is unambiguously about US work authorisation. **Ask** when it is an enum of authorisation *types* (measured: Vercel's "Please choose the option that describes your work authorization"), or when the country is not the US. A boolean cannot pick among four visa categories. |
| `requiresSponsorship` | "Will you require visa sponsorship now or in the future?" | **Auto** for the direct phrasing — the stored field is phrased positively, so matching it to the question is mechanical. **Ask** on the inverted phrasing ("Do you have the right to work without sponsorship?") — §3.1 rule 2, §10.1. |
| `usCitizen` | "Are you a US citizen?" | **Auto.** |
| `canStartImmediately` | "Can you start immediately?" / "Notice period" | **Auto** for the yes/no. **Ask** for a date or a notice period in weeks — we store a boolean, not a date. |
| `willingToRelocate` | "Willing to relocate?" | **Auto.** |
| `officeDaysOk` | "Able to work from the office N days/week?" | **Auto** for yes/no. **Ask** when it asks for a specific number of days. |
| `maxTravelPercent` | "Able to travel up to X%?" | **Auto** when the form's X ≤ stored max → yes; when X > stored max → **no**, which is also an Auto answer, and is the honest one. **Ask** when it asks the user to state a percentage and the control is an enum whose buckets straddle the stored value. |
| `salaryAsk` (`range_bottom` \| `range_midpoint` \| `range_top` \| `fixed_amount` \| **NULL**) + `fixedSalaryAskUsd` | "Salary expectation", "Desired compensation", "Expected rate" | **Auto** when `salaryAsk = 'fixed_amount'` (use `fixedSalaryAskUsd`, which the DB's biconditional CHECK guarantees is present), or when `salaryAsk` is range-relative **and a range was actually parsed from this posting**. **Ask** in every other case — see §4.4, which works the NULL case through in full. |
| `minAnnualSalaryUsd` | "Minimum acceptable salary", "What is the lowest you would accept" | **Ask. Never auto** — see below. A walk-away **floor**, *not* the ask; never reuse it as the ask and never use the ask as the floor (a2830b9 is explicit: a user can sensibly have a floor of 100k and ask for 140k). A floor of NULL is **never** read as 0. |
| `optIn*` (4 booleans, default false) | Newsletter / job-alert / SMS / WhatsApp checkboxes | **Auto, and always to the stored value**, which is `false` unless turned on. Never ticked by default, never ticked because the form pre-ticked it — a pre-ticked opt-in whose stored value is `false` is **actively unticked**. |
| `hasOutsideBusiness`, `hasNonCompete`, `hasGovernmentTiesOrConflicts` | "Do you have a non-compete?", "outside business interests?", "government ties / conflicts?" | **Auto** for the plain yes/no. **Ask** whenever the control also demands an explanation ("if yes, describe") — the description is free text, which is in the never list. |
| `backgroundCheckConsent` | "Do you consent to a background check?" | **Auto only when `true`.** When `false` or unset, **Ask** — because a form that requires consent and gets "no" is an application that fails, and the user should decide that rather than discover it. Never auto-`true`. |
| `yearsOfExperience` | "Years of experience" | **Auto** for a number input. **Auto** for an enum whose bucket unambiguously contains the stored value. **Ask** when buckets straddle it. |
| `skillRatings` | "Rate your proficiency in X" | **Auto only on an exact skill-name match** and only when the form's scale is mappable to 0–10 without rounding that changes the claim. **Ask** otherwise. Never rate a skill that is not in the map — epic `c02e645`'s truthfulness rule. |
| `aiToolsUsed` | "Which AI tools have you used?" (multi-select) | **Auto** for the intersection with the form's options. Never add an option that is not in the stored list. |
| `howDidYouHearAboutUs` | "Where did you first hear about this role?" | **Auto** for a free-text input. **Ask** for an enum (measured: Vercel's is a required combobox) — our stored value is free text and may not be one of the options, and picking the closest one is guessing. |
| `resumeUploadConsent` | gates the file upload | **Not a form field.** If `false`, the resume is not attached, and a form that requires one **Asks**. |
| `voluntary_disclosures.*` (race, gender, veteran, disability, pronouns) | EEO / self-identification sections | **Auto only on an exact option match**: the form must offer an option that means the same thing as the stored value. If the stored value is `NULL`, **leave blank** — never "decline to answer", which is a different answer. If the form's taxonomy has no matching option (measured: Ashby's "Hispanic or Latine", "Neurodivergent"; Vercel's sexual-orientation and transgender questions, which we do not store at all), **leave blank**. If such a question is *required*, **Ask**. |
| — (nothing stored) | Cover letter, "why us", any essay, any attestation, any password, any payment field, any question not above | **Never auto.** Required → Ask. Optional → Blank. |

**The `requiresSponsorship` row above is corrected; it used to contradict
§3.1 and §10.1.** An earlier version of this row said "**Auto**, including
the inverted phrasings … because the inversion is mechanical" — full stop,
no `Ask`. That clause was superseded by Nicole's decision of 2026-12-10
(§3.1 rule 2, recorded again in §10.1): a *negated* eligibility question —
`requiresSponsorship` among them — is `Ask`, not `Auto`, because neither
layer reads polarity independently: both read the same label (§3.1's third
failure mode), so a hidden or spoofed negation flips them together while
the human sees the direct question. Agreement bounds key *identification*,
never polarity — it contains nothing here and contains nothing for any
other negated boolean either, so do not read this row as implying that
agreement makes other inversions safe. What separates the eligibility set
from the low-stakes negated booleans is the cost of being wrong: a false
statement to an employer about the user's legal status (never-list item 8).
Flagged by the sonnet auditor of `86b656a`,
fixed here (`6cd010b`). Only the inverted-phrasing clause was wrong — the
direct phrasing's `Auto` above is unchanged and the reasoning for it still
holds.

**Why the floor is Ask-only, added after review.** It is the one value in
the table where §3's "worst case is the wrong stored value in the wrong
stored field" is not benign. Typed into a "desired salary" control, a
walk-away floor costs the user real money in a negotiation they never knew
had started — and never-list item 5 does not catch it, because the floor
*is* a number they set. §4.1's rule against reusing the floor as the ask is
vocabulary, i.e. a heuristic, i.e. the thing §3.1 says fails silently on
exactly the inputs that matter. **Disclosing a negotiating floor is a
decision, not a fill.** The cost is a pause on the minority of forms that
ask for a minimum rather than an expectation; the alternative is a silent,
invisible, permanent loss for that user on that job.

### 4.2 What happens to a field with no stored answer

**The scoping principle, which governs everything in §6 as well: the
"required with no answer" test is evaluated per control that the form
actually renders, never against the preference model as a whole.** An
unanswered preference is not a problem until a form asks for it. A design
that gated on preference completeness would block every application on
every blank field, which is both useless and the wrong shape — real forms
ask for maybe a dozen of the thirty-odd things we store, and which dozen is
a property of the posting, not of the user. The plan is built by walking the
*inventory*; a preference nobody asked about never appears in it and can
never cause a pause. (Concretely: a posting with no salary question can
never be blocked by an unset `salaryAsk` — §4.4.)

The same principle in its contrapositive is why the allowlist in §6.2 is
safe: a control the form renders and we cannot answer is always visible to
the plan, because the walk is over controls.

Then, per control:

- **Required** → the job pauses and asks (§6). The question is stored
  verbatim as the user sees it, with the control's option list if it has
  one, so the answer can be collected as a real choice rather than as prose.
- **Optional** → left blank, and recorded in the plan as `skipped` with the
  question text, so the fill plan the user reviews is honest about what was
  not answered.

### 4.3 The saved-answers question

`1796800000004`'s own comment defers "any saved questions bank" to "the
apply mechanism's own design pass". This is that pass, and the answer is:
**yes, but not in this epic.** The pause-and-answer flow (child #6)
naturally produces (question text, control shape, the user's answer) tuples.
Persisting them keyed by a normalised question is obviously valuable — the
second application that asks "Where did you first hear about this role?"
should not ask again. But a reusable answer bank has its own design
questions (what counts as the same question; per-employer or global; how a
stale answer is corrected) and the standing directive is depth, not
breadth. **Record the answers from day one in a shape that a later bank can
read; do not build matching or reuse yet.** The cost of that is one column
and a bit of care in child #6; the cost of getting it wrong later is
re-asking the user everything.

### 4.4 Worked example: the salary question, and `salaryAsk IS NULL`

`a2830b9` makes `salaryAsk` nullable with **no "don't ask" option**, so NULL
means exactly "the user has not chosen yet". The a2830b9 implementer's
recommendation — refuse to act on salary while it is NULL, on the same
reasoning that stops an unset floor from quietly becoming $0 — is right, and
this design adopts it. Spelled out, because "refuse to act" has several
distinguishable cases and they do not all behave the same.

There are two independent unknowns, and conflating them is the trap:

- **Is there anything to compute from?** A property of the *posting*: did we
  parse a salary range from it?
- **Does the user know what they want?** A property of the *user*: is
  `salaryAsk` set?

And one gate in front of both, per §4.2: **does this form even ask?**

| Form asks for pay? | Range parsed from posting? | `salaryAsk` | ApplyBot does |
| --- | --- | --- | --- |
| **No** | — | — | **Nothing. Fills the rest of the form normally.** An unset `salaryAsk` must never block an application whose form has no pay question — that is the §4.2 principle, and getting it wrong would make the bot useless on most postings. |
| Yes, optional | any | any | **Leaves it blank**, recorded as `skipped` in the plan with the question text. An optional pay box is the one place where saying nothing is a legitimate position, and it is reversible. Never pause on it. |
| Yes, **required** | any | `fixed_amount` | **Auto**: `fixedSalaryAskUsd`, which the DB's biconditional CHECK guarantees is present. The posted range is irrelevant to a fixed ask — worth saying, because this is the advice to give a user who keeps getting asked. |
| Yes, **required** | yes | `range_bottom` / `range_midpoint` / `range_top` | **Auto**: computed from the parsed range (midpoint rounded to whole dollars). The bound checks below still apply. |
| Yes, **required** | **no** | `range_bottom` / `range_midpoint` / `range_top` | **Ask**, with the *posting*-shaped reason: "this posting doesn't show a pay range, so there's nothing to take the bottom/midpoint/top of — what should ApplyBot ask for here?" |
| Yes, **required** | any | **NULL** | **Ask**, with the *user*-shaped reason: "you haven't told ApplyBot what to ask for when a job posts a pay range — pick one, or give a number just for this application." |

Answers to the four questions raised, in order:

1. **Does NULL block the whole application, or just the field?** Just the
   field — but the field is required, so the *job* pauses, because there is
   no such thing as submitting a form with a required field empty. The
   practical answer is "the application waits"; the structural answer is
   "one question is open". That distinction matters for the UI: a pause
   carries a **list** of questions (§6.8) and salary is one entry in it,
   resolved in the same round-trip as the others rather than as a special
   blocking condition. **There is no salary-specific gate in the code** — it
   falls out of the ordinary required-with-no-answer rule, which is the
   strongest evidence that the rule is the right shape.
2. **Does it differ by submission mode?** Yes, and in the direction
   guessed. Under `submit_on_behalf` a required pay field with no derivable
   answer must pause: nothing may submit a form with a guessed number or an
   empty required box. Under `prep_only` the honest behaviour is to **record
   the question but not treat it as a blocker** — the deliverable there is a
   plan the user completes themselves, and "ApplyBot worked out every answer
   except the pay one, and here's why" is a good outcome. In the plan:
   `prep_only` finishes `succeeded` with its `ask` entries rendered as
   *"left for you"*; `submit_on_behalf` turns any `ask` entry into a pause.
   One rule, two renderings — and that is the general shape of the mode
   difference (§7.2), not a salary special case.

   *Phrasing corrected after review: an earlier draft said "ApplyBot filled
   everything except the pay box", which describes a held session that v1
   `prep_only` does not have — it never fills anything at all (§5.0). The
   rule is unchanged; the sentence was describing the wrong product.*
3. **Is "no range in the posting" different from "the user hasn't chosen"?**
   Yes, and they get different reasons, different copy and different fixes.
   The first is about this posting and is fixed by naming a number for this
   application. The second is about the user's settings and is fixed once,
   in preferences, for every future application. A single "couldn't answer
   the salary question" message would send the user to the wrong place half
   the time. So the pause reason carries which of the two it is, and the
   preferences-shaped one offers "set this for every application" alongside
   "just answer for this one".
4. **Must a posting with no pay question be unaffected?** Yes — §4.2's
   principle, and it earns a named test in child #2: *a user with every
   salary preference NULL applies cleanly to a form that has no pay
   question.*

Two bound checks, applied to every auto-filled pay value, both of which
**pause rather than clamp**:

- **The ask must not be below the floor.** If the computed ask is below
  `minAnnualSalaryUsd`, that is a contradiction inside the user's own
  settings — most plausibly a range-relative ask on a posting whose range
  sits under their floor. Pause, state both numbers in plain words, let the
  user decide. Clamping silently would either understate their floor or
  overstate their ask, and neither is our call.
- **The ask must be within the app's accepted salary bound.** Import
  `MAX_ANNUAL_SALARY_USD` from `packages/shared` once ticket `5284798` has
  consolidated it. **Do not add a fourth copy**; this design needs no
  constant of its own.

A note on wording, since it reaches users: there are now three salary
numbers across two pages — the search filter's minimum, ApplyBot's
walk-away floor, and ApplyBot's fixed ask — and the labels do not
distinguish them. That has its own ticket. Its only claim on this design is
that every pause reason, and every line of §1, must be readable by someone
who does **not** know which field is which: say what the number *does* ("the
lowest you'd accept", "what ApplyBot asks for"), never name a field.

---

## 5. Q3: the submit boundary

The existing boundary (`c71be74`) splits `ApplyBotSubmission` into
`prepare` (retriable) and `submit` (once, ever). The worker commits
`phase='submitting'` and *awaits the commit* before calling `submit`.

This section **splits the retriable half in two** — `plan` and `fill` — for
a reason that only became visible once §7.2 was written, says what goes in
each of the three, strengthens the existing boundary against the new
pause-and-resume path, and designs the submission test.

### 5.0 Why `prepare` has to become `plan` + `fill`

`prepare` as first written was ten steps, of which steps 1–5 produce the
fill plan and steps 6–10 type the user's data into the page. §7.2 then says
v1 `prep_only` was to be handed `{prepare}` and deliver *the plan* to the
user.

Those two statements together are a bug, and it is a privacy bug, not a
correctness one: under `prep_only` the deliverable exists at step 4, and
steps 6–10 would then type the user's name, phone, email, work-authorisation
answers and city into a third-party page, attach their resume, and throw all
of it away when the context closes. **Nothing is gained and everything is
exposed.** §5.1's old framing — "everything the employer never sees" — is
also false the moment a vendor autosaves drafts or fires field-level
telemetry, and §5.4 explicitly assumes same-origin non-submit requests
exist, so the document was relying on both readings at once.

So the retriable half is two steps with a seam between them:

| | `plan` | `fill` | `submit` |
| --- | --- | --- | --- |
| Employer-visible side effects | none beyond an ordinary page view | possible (drafts, telemetry) | the application |
| User data typed into the page | **none** | all of it | — |
| Retriable | freely | freely | **never** |
| Phase while running | `navigating` | `filling` | `submitting` |
| `prep_only` runs it | yes | **no** | no |
| `submit_on_behalf` runs it | yes | yes | yes |

A happy side effect: `phase='filling'` now means what its name says. Under
`prep_only` the job never advances past `navigating`, because nothing is
ever filled — so `markApplyJobFilling` stops being a step every job takes
whether or not it fills anything.

### 5.1 What goes in `plan` and `fill`

**`plan` — no user data reaches the page.** Reading a public posting and its
public apply form is what any visitor does.

1. Resolve posting → apply form (may change host; egress filter unchanged).
   Identify the vendor.
2. Consult the destination policy (§7.3). `never` → stop here; not a
   submission question.
3. Extract the field inventory from the rendered DOM (§3 layer 2 — the
   `controlId` handles are established here, with uniqueness asserted).
4. Build the **fill plan**: every control → `fill(preferenceKey, value)` |
   `ask(question)` | `skip(question)`, via §3's layers 3 and 4 and their
   agreement rule. Run the never-answer rule table over it. Choose the
   resume (§8) but **do not attach it**.
5. Locate the submit control and resolve it **uniquely**. If it cannot be
   uniquely resolved, or the only forward control is a Next/Continue
   (§6.5), pause. **This is where the single-click guarantee is
   established** — `submit` never searches for a button. Also record the
   vendor's expected submit endpoint (§5.4 requires it).

`plan`'s output is durable and is the whole deliverable of `prep_only`.

**`fill` — the user's data goes into the page. Only ever reached when
something will actually be submitted.**

6. If the plan contains any `ask`, **pause** (§6.8) and do not fill. (Under
   `prep_only` this branch is unreachable because `fill` is never called;
   the asks are simply listed for the user.)

   **AMENDED 2027-01-01 BY NICOLE (ticket `20576dc`): "nothing is typed
   before you answer" is no longer universally true, and the exception is
   named here rather than left to be discovered.** `plan` — not `fill` —
   may now type into ONE class of control before the user has answered
   anything: a box whose options do not exist in the page until it has
   been typed into, declared by the vendor adapter
   (`AtsDomRules.fetchedOptionControls` in
   `src/applybot/ats/types.ts`, declared for Lever in
   `ats/adapters/lever.ts`; §2.1's form survey predates this widget and
   does not mention it). Lever's "Current location" is the only one
   measured.

   **Why there is no version of this that does not type.** The widget's
   answer must be *chosen* from a list it fetches as you type; a typed
   value is discarded — Lever's own `retrieveLocations.js` empties both the
   visible box and the hidden `selectedLocation` input on blur unless an
   option was selected. So the available options cannot be learned by
   reading the DOM, only by asking the widget for them, and without them
   the user can only be asked a question with no answers in it. Every
   Lever posting has this field, so the alternative was that ApplyBot
   could never complete a Lever application at all.

   **What bounds it, and all four are load-bearing:**
   - It is **gated on `fillPermission`**. A `prep_only` job types nothing,
     which is what that user's preferences page promises in those words.
   - What is typed is a **query**, never an answer: the user's stored value
     (or, on a resume, the option she already chose) used as a search term.
   - The widget's own clear-on-blur empties both of its fields afterwards,
     so **the form is left as it was found** rather than half-filled. The
     behaviour that broke filling is the behaviour that cleans up after the
     lookup.
   - **Nothing is chosen for her, at any arity.** A lookup returning
     exactly one option is still a question. Her words: "pauses and asks
     her to pick one."

   Read-back is untouched by all of this: the value recorded in the plan is
   the option *she* picked, which is exactly the text the box holds once it
   is clicked, so step 8 compares like with like and is not softened by a
   character. A value derived from the page after the fact would be the
   forbidden move wearing a disguise, and is not made.
7. Fill: set values by `controlId` handle; attach the resume from
   `resumes.file_bytes` as an in-memory Buffer via `setInputFiles` (no disk
   write, consistent with `f8c096b`; see §3's resume-exfiltration note).
8. **Read back** every filled value from the handle it was written to and
   compare to the plan. Any mismatch → stop, pre-submit, with the plan and
   the mismatch recorded.
9. Pre-submit validation sweep: no control the form marks required is still
   empty; no validation error is rendered. A failure here is pre-submit and
   askable, which is the whole reason to do it before the boundary rather
   than discover it after.
10. Install the submission observer (§5.4). The response listener must be
    attached before the click, and attaching it is not an irreversible act,
    so it belongs on this side of the boundary.

### 5.2 What goes in `submit`

Exactly one irreversible action and then observation. Nothing else:

```
click(the control resolved in plan step 5)
await the observer's verdict, bounded by a timeout
```

Explicitly forbidden inside `submit`: locating a control, filling a field,
a second click, a retry, a reload, any navigation we initiate, any
"if that didn't work, try…". Every one of those is a second application
risk. If `submit` needs any of them, the design is wrong and the work
belongs in `plan` or `fill`.

### 5.3 Pause-and-resume adds a second code-guarded requeue path, and the schema should stop guarding by discipline

*Corrected after review. An earlier draft of this section said
pause-and-resume "opens a hole", implying there was none. There was
already one, guarded by code.*

Today the structural guarantee is the CHECK
`status <> 'queued' OR phase = 'queued'` plus the claim predicate's
`phase = ANY(PRE_SUBMIT_PHASES)`. Together they make "a claimable row past
the boundary" unrepresentable — **as long as nothing writes
`status='queued', phase='queued'` onto an existing row that should not have
it.**

Something already does. `recoverAbandonedApplyJobs` writes exactly that
pair, under a `CASE a.action WHEN 'requeue' THEN ...` guard that is correct
today: the `requeue` action is only chosen for `phase = ANY($2)` rows. So
the current protection against resurrecting a submitted row is **the
correctness of that `CASE`**, not the schema.

Pause-and-resume adds a *second* such path — the user answers the question
and the job goes back on the queue — and a third is an obvious future
operator script ("retry this job"). Each one is one `CASE` or one `WHERE`
away from resurrecting a row that already crossed the boundary, because
resetting `phase` to `'queued'` satisfies the CHECK. One code-guarded path
reviewed by `fable` is a defensible risk; three written at different times
by different agents is not.

**Move the guarantee into the schema, the way `c71be74` did for the first
one.** This strictly improves all three paths, including the existing
sweep, rather than only covering the new one:

```sql
ALTER TABLE applybot_jobs ADD COLUMN submit_attempted_at timestamptz;
-- written in the same UPDATE as phase='submitting', by beginApplyJobSubmit
ALTER TABLE applybot_jobs ADD CONSTRAINT applybot_jobs_submitted_never_requeued
  CHECK (submit_attempted_at IS NULL OR status <> 'queued');
-- and, so the column cannot drift from the phase by discipline:
ALTER TABLE applybot_jobs ADD CONSTRAINT applybot_jobs_submit_attempt_matches_phase
  CHECK ((submit_attempted_at IS NOT NULL) = (phase IN ('submitting', 'submitted')));
```

A row that has ever attempted a submit can then never be `queued` again, by
any code, whatever it does to `phase`. The claim predicate's existing phase
filter stays as the belt to this braces, exactly as the current CHECK is the
backstop to the predicate. `beginApplyJobSubmit` is the only writer of
`submit_attempted_at`, set in the same statement as the phase step.

The second CHECK is what keeps "only writer, same statement" from being a
convention: with it, a write that sets the phase and forgets the column (or
sets the column and forgets the phase) is rejected rather than merely
wrong. Note it has a consequence to handle in the migration — the
`'requeue'` branch of the recovery sweep must now clear
`submit_attempted_at` alongside `phase`, which it can always do safely
because that branch only ever fires on pre-submit rows where the column is
already NULL.

Four more things the resume path needs:

- **A pre-submit pause must be distinguishable from an unknown submit, and
  the distinction must not be a string.** `needs_human` today means **two**
  things, not one — "I may have submitted and I do not know"
  (`UNKNOWN_SUBMIT_REASON`) and "it did submit but I could not record it"
  (`SUBMITTED_NOT_RECORDED_REASON`), told apart by phase. A pre-submit
  pause becomes a third, told apart the same way: `needs_human` **with a
  pre-submit `phase`** means "paused, waiting for an answer, safe to
  resume"; with a boundary phase it means "never resume".
  **Corrected 2026-12-29 (§17f5e3d, prose only — this does not change the
  invariant above): "safe to resume" is true of every pre-submit pause,
  but "waiting for an answer" is not — §6.8 distinguishes a field question,
  which is, from a structural notice, which has no answer to wait for and
  for which resuming only re-pauses.** `isPastSubmitBoundary` already
  answers this and already fails closed. The
  resume operation's predicate is therefore
  `WHERE status='needs_human' AND phase = ANY(PRE_SUBMIT_PHASES) AND submit_attempted_at IS NULL`.
- **Resume must not be an enqueue.** `ACTIVE_STATUSES` includes
  `needs_human`, so `enqueueApplyJob` already refuses to create a second
  job for an application that is waiting on a human, and that must not
  change — it is the thing stopping the user from double-applying by
  clicking the button again. Resume updates the *existing* row, preserving
  the one-active-per-application index.
- **Resume must not consume an attempt.** `attempts` is incremented by
  `claimNextApplyJob` and bounded by `MAX_APPLY_JOB_ATTEMPTS = 3`, and it
  exists to stop a posting that kills the worker from cycling forever. A
  pause is not a failure: a user who answers two questions in two rounds
  would otherwise have one claim left before the queue gives up on their
  application, which is absurd. So resume decrements, or (cleaner) the
  resume write resets `attempts` to its pre-pause value, or `attempts` gets
  a sibling column counting only *crash* claims. Child #3 picks one; the
  test that matters is **three pause/resume cycles followed by a normal
  run.**
- **The questions and the plan are a new PII store, and need an owner and a
  retention answer.** Both tables are scoped by `user_id` with
  `ON DELETE CASCADE` to `users`, like every other table here, and every
  read is scoped to the requesting user — the plan contains the user's
  name, phone, email, eligibility answers and chosen resume, so a
  job-id-only lookup would be a cross-user read. Retention is the question
  `f47450a` closed for screenshots and this re-opens in a column: a plan
  for a finished application has no further use, and keeping it forever
  turns ApplyBot into a second copy of the user's PII indexed by employer.
  Recommendation for child #3, flagged for Nicole rather than decided:
  **keep the plan while the job is live or waiting on a human, and on
  terminal success reduce it to the *decisions* with the identity values
  redacted** — which control, which preference key, which action, any
  polarity inversion and any interpretation it made, but not the name,
  phone, email or city it put in. `reset-user.ts` must clear both.

  *Corrected after review: an earlier draft said "reduce it to the
  questions-and-answers", which deletes exactly the thing never-list item 3
  promises — "it writes down what it decided and shows you, and keeps that
  record". The derivations (travel comparison, experience bucket, a
  negated boolean) are the interesting half and they survive redaction
  fine, because a decision is `maxTravelPercent → yes` and carries no PII.*

### 5.4 The test for "has this actually submitted?"

*Substantially rewritten after review. The first version of this section
got the asymmetry backwards in both directions and created the one verdict
its own opening paragraph said must not exist. Both errors are described
below rather than quietly removed, because each one is a trap the next
implementer could fall into again.*

### The verdict space, and why it has exactly two members

**At or after the boundary there are exactly two verdicts: *definitely
submitted*, and `needs_human`.** There is no "definitely not submitted",
there is no `failed`, and nothing may be inferred from the absence of
evidence in either direction.

Why `failed` in particular is forbidden here, which is the error the first
draft made: `failed` reads as terminal, and it *is* terminal for the
worker — but it is **not** terminal for the application.
`ACTIVE_STATUSES = ["queued", "running", "needs_human"]` excludes it, and so
does the `applybot_jobs_one_active_per_application` partial index. A
`failed` job therefore leaves "Apply with ApplyBot" clickable, and the next
click inserts a fresh job and submits again.

The path that makes that real, not theoretical: Lever and Greenhouse sit
behind Cloudflare. The POST reaches the origin, the origin stores the
application, the response is slow, and the **edge** returns 502/504/524.
The first draft's rule called that "received and rejected — safely not
submitted". The user re-applies. The employer gets two applications from
one person. That is precisely the outcome `c71be74` and never-list item 12
exist to prevent, and only the two-verdict reading makes item 12 true as
written.

A second reason, downstream, that confirms the rule rather than merely
supporting it: writing `failed` onto a `phase='submitting'` row is not
something the existing code can do. `recordApplyJobError` decides the
terminal status *in SQL from the phase*, and its whole point is that
at-or-past-boundary becomes `needs_human`. So child #8 would have had to
add a new writer that bypasses that mapping — building the one thing
`c71be74` exists to make unnecessary. **When a design needs a new way to
write a status, that is the signal to re-read the design, not to write the
writer.**

So a genuinely rejected submit costs the user one question. An edge timeout
on a stored application costs them a duplicate application. The rule prices
those correctly.

### The positive verdict, and why "one 2xx" is not enough

The first draft also said a false positive was merely "an unnecessary
question". That is exactly wrong: a false positive produces **no** question
and a silently lost application — the user believes they applied and never
finds out. There is no cheap side to this asymmetry. Both wrong verdicts are
expensive, in opposite ways, which is why *unknown* has to be the default
and both verdicts have to be hard to reach.

"Exactly one non-GET to the ATS origin returned 2xx" is satisfied by
telemetry, a draft autosave, a captcha token exchange, or an analytics
beacon. If page-side validation blocks the real submit while a telemetry
POST returns 200, the first draft recorded `succeeded`. So the positive
verdict needs **three** conditions, all of them:

1. **The request matches the vendor's declared submit matcher.** Not
   "URL + origin" — a **matcher**: `{method, urlPattern, bodyPredicate?}`,
   named by the adapter and recorded in `plan` step 5. URL+origin alone is
   not expressive enough: if Ashby submits through a shared GraphQL
   endpoint, every request in the session matches the same URL and
   uniqueness is unobtainable, so the matcher needs to be able to say
   "POST to `/api/graphql` whose body names the application mutation".
   Anything that does not match is not evidence of anything.

   The origin in the pattern is the **ATS's**, not the page's: on an
   embedded board such as `databricks.com/...?gh_jid=`, the submit POST
   goes to Greenhouse. A vendor with no declared matcher can never reach
   the positive verdict, which is the correct default for a vendor we have
   not studied — see the calibration problem below, which is how a vendor
   stops being un-studied.
2. **The response is 2xx, or a 3xx whose `Location` matches the adapter's
   declared *confirmation* URL.** The 3xx case is not a concession: Lever's
   form is `<form id="application-form" method="POST"
   enctype="multipart/form-data">` with **no `action`**, so it posts to the
   apply URL itself and a 302/303 to a thank-you page is its normal success
   shape (verified live). But a bare "any 3xx on the matched endpoint"
   accepts a redirect to an **error** page just as happily, which is the
   silently-lost-application bug this condition exists to prevent. So the
   redirect target has to be checked, not just its existence. A 3xx whose
   `Location` is unknown, or is not the declared confirmation URL, is
   unknown.
3. **The adapter's confirmation assertion passes — or, where the adapter
   has none, the form is gone *and* nothing on the page reads as an error.**
   "The form is gone" on its own is not enough, and that was a real hole:
   a failed submit that returns a matched 2xx with an error body and
   re-renders the page as an error screen removes the form and would have
   satisfied this condition. So the fallback is form-gone **plus** no
   error-or-retry vocabulary rendered (*error, failed, could not, unable,
   try again, something went wrong, please resubmit*), and the preferred
   form is a positive assertion the adapter names. A 2xx with validation
   errors still on screen is *unknown*, not success.

Anything else — no matching request, more than one matching request, a
matching request that never completed, 4xx/5xx, a matched 2xx with the form
still rendered, a 3xx to somewhere unrecognised, a form-gone page that reads
as an error, or a timeout — is **unknown**, and unknown is `needs_human`.

Each of the three conditions now rejects a specific way an application gets
silently lost: condition 1 rejects telemetry, condition 2 rejects a redirect
to an error page, condition 3 rejects an error screen that happens not to
contain the form.

### The adapter-calibration problem, and the observation record that solves it

Condition 1 has a bootstrapping problem worth stating in full, because it is
the most likely way this design fails in production rather than in review.

**A submit endpoint cannot be learned without a real submission.** The
fixtures (§9.1) are sanitised of scripts, the design forbids submitting to
real employers, and Greenhouse's and Ashby's submits go out from JavaScript
— so for those two vendors there is no honest way to know the matcher in
advance. Lever is the exception and only because its markup is declarative:
no `action` on a `method="POST"` form means it posts to the apply URL, and
that is derivable by reading. For the other two, a wrong declared matcher
fails condition 1 on **every** real run, every application ends
`needs_human`, and the design is safe, unusable, and broken in a way that
only production reveals.

**So the observer records what it saw, and the first real run per vendor
calibrates that vendor's adapter.** On any outcome other than a clean
positive, the `needs_human` record carries the list of non-GET requests the
observer saw: **method, URL and status only — never bodies**, which may
contain the user's answers and must not be stored a second time. The user
sees "ApplyBot does not know whether this went through"; the operator sees
exactly which request was the submit, and writes it into the adapter.

Three properties worth having explicitly:

- It makes the un-studied-vendor default **self-correcting instead of
  permanent.** One real application per vendor, which someone was going to
  send anyway, turns "can never reach the positive verdict" into a matcher.
- It is the debugging record for a vendor that changes its endpoint later —
  the same role §3.1's fixture diff plays for field drift.
- It costs nothing and is bounded: a handful of rows of three short strings,
  on jobs that already stopped.

It also means the honest rollout order per vendor is **one deliberate
calibration application, resolved by hand, before any friend uses
`submit_on_behalf` on that vendor.** That belongs in the ticket, not in
someone's head.

### Reasons, so the three needs_human cases ask different questions

The existing two strings stay as they are. A 4xx/5xx needs a third, because
"I do not know" is true but unhelpful when we know more than that:

> *"The employer's server answered <status>. ApplyBot did not retry, and
> does not know whether your application went through — check before you
> try again."*

It is still `needs_human`, so the one-active index still blocks re-enqueue
until the user resolves it. The only thing the extra reason changes is what
the user is told, which is the difference between a useful question and a
shrug.

### Why the network observation leads, and its limit

The HTTP response is what the employer's server actually produced; the
post-submit DOM is a client-rendered state a redesign can alter at will. On
Greenhouse specifically there may be no navigation to observe at all
(§2.1 — inferred from a `method="get"` form, not watched on the wire). But
**the DOM check is not optional**, because it is condition 3 and it is the
only one telemetry cannot satisfy. Network for *what the server said*, DOM
for *whether the form is still asking*.

A vendor confirmation assertion (a known confirmation URL or a "Thanks for
applying" marker) satisfies condition 3 most strongly, but remains strictly
one-directional: **its absence is never evidence of non-submission.** A
vendor changing its confirmation copy must not be able to produce a
duplicate application; under the two-verdict rule it cannot, because the
worst it can do is force an unknown.

Two ordering rules as load-bearing as the boundary commit itself, and they
belong in the same comment block in `worker.ts`:

- The listener is attached in `fill` (§5.1 step 10), before the boundary
  commits. Attaching it after the click loses the response; attaching it
  inside `submit` is also correct but puts avoidable code on the
  irreversible side.
- The click is the **last** statement that can cause an outbound request.
  Everything after it only reads.

### 5.5 `prep_only` must not be able to fill *or* submit

The cleanest expression of `submission_mode = 'prep_only'` is not "call the
later steps but make them no-ops". It is: **the worker is never handed the
functions at all.** `ApplyBotSubmission` becomes a union:

```ts
type ApplyBotSubmission =
  | { plan: (page, job) => Promise<FillPlan> }                       // prep_only
  | { plan: ...; fill: (page, job, plan) => Promise<void>; submit: ... }
```

and the worker calls `markApplyJobFilling` only on the second shape and
`beginApplyJobSubmit` only after `fill` returns. A prep-only job then
cannot cross the boundary, and cannot type the user's data into the page
either, because in both cases there is nothing to call. Same spirit as
`stepPhase` being private so `'submitting'` is reachable only through
`beginApplyJobSubmit` — the capability is absent, not declined.

Worth stating because it is the whole value of the union: **a bug in the
fill code cannot leak a prep-only user's PII into an employer's page, and a
bug in the submit code cannot submit a prep-only user's application.**
Neither function is present to be called.

---

## 6. Q4: pause-and-surface, concretely

A pause is only as good as its detection; an undetectable uncertainty is an
unsafe one. Each row below is a rule child #2/#4 must implement, with the
signal it reads. Everything here happens in `plan` or `fill`, strictly
before the boundary.

### 6.1 A required field with no stored answer

**Detect:** requiredness is machine-readable on every form measured —
`required`, `aria-required="true"`, a trailing `*` in the label text
(Greenhouse renders `First Name*`), or a vendor rule. Combined with the fill
plan: `required && plan.action !== "fill"` → ask.

**Scoped per rendered control, never against the preference model** (§4.2).
The walk is over the inventory, so a preference the form never asks about
cannot cause a pause. §4.4 works this through on the sharpest instance —
an unset `salaryAsk` and a posting with no pay question.

**Residual risk:** a form that enforces requiredness only server-side.
Caught by the pre-submit validation sweep (§5.1 step 9) if it renders an
error, and otherwise by the 4xx branch of §5.4. Accepted.

### 6.2 A question absent from the preference model

**Detect:** this one is not detected — it is the **complement of a closed
set**, which is why it cannot be missed. Layer 3 is an allowlist, and layer
4 may only return a `preferenceKey` from the list we sent it. A control that
neither claims is unclaimed by construction; unclaimed + required → ask,
unclaimed + optional → blank. There is no "unrecognised but probably fine"
branch to get wrong.

This is also the answer to a worry worth naming: the mapper cannot "decide"
to answer a question it doesn't understand, because answering requires
naming a stored key, and there isn't one.

### 6.3 A CAPTCHA

**Detect (measured present on all three ATSes):**

- `[name="h-captcha-response"]`, `#hcaptchaResponseInput` (Lever)
- `textarea[name^="g-recaptcha-response"]`, `#g-recaptcha-response*`
  (Ashby, Greenhouse)
- `[name="cf-turnstile-response"]`, `.application--turnstile`, a Turnstile
  site key in the page bootstrap (Greenhouse)
- any cross-origin `iframe` whose src host is a known challenge host
  (`hcaptcha.com`, `*.recaptcha.net`, `google.com/recaptcha`,
  `challenges.cloudflare.com`)
- a visible challenge widget (the above, rendered with non-zero size)

**What is and is not knowable:** presence is reliably detectable, including
for *invisible* variants, because the response field exists in the DOM
whether or not a challenge is shown. Whether it will *challenge* this
session is not knowable before the submit. So presence alone cannot mean
"stop" without making autonomous submission impossible on every major ATS —
and it cannot mean "proceed" without accepting that a silent failure or a
silent de-prioritisation may follow.

**Design:** make it a **policy input, not a hardcoded behaviour**, because
it is Nicole's call and it is the same call as `e8ee08b`:

- A **visible, rendered** challenge → always pause. "Prove you're human"
  is in the never list, unconditionally.
- An **invisible** check present → the destination policy decides
  (§7.3). Default while `e8ee08b` is undecided: **`prepare_only`** for any
  destination with an invisible bot check — meaning ApplyBot produces the
  plan and the user applies themselves (§7.2), **not** "ApplyBot fills and
  the user submits", which is what an earlier draft said here and which the
  §5.0 split made false. That default is the one that cannot harm a real
  person's job hunt, and it is reversible by a table entry once she decides.
- Never solve, never pay a service, never retry a challenged submit.

**Who performs the downgrade, and the honest limit of §5.5's
"structurally".** The two `prepare_only`s arrive by different routes and the
guarantee is not the same strength:

| | Source | Worker holds | Guarantee |
| --- | --- | --- | --- |
| User's mode is `prep_only` | `application_preferences` | `{plan}` | The capability is **absent**. A bug in `fill` or `submit` cannot run them. |
| Destination policy says `prepare_only` | `destinationPolicy` inside `plan` step 2 | `{plan, fill, submit}` | The capability is **declined**. `plan` returns a plan marked `prepareOnly`, and the worker must then skip `fill` and never commit the boundary. |

The second is a code-guarded decision, not a structural one, because the
policy is only knowable *after* the browser has opened the posting — by
which time a `submit_on_behalf` user's worker already holds all three
functions. Saying so out loud matters because §5.5's argument reads as
covering both and it does not.

Two cheap things that make the declined path nearly as strong, both for
child #5: **the decision is a property of the returned plan, not a flag
read later** (so the worker's one check is "does this plan permit
filling?", at the single point where `fill` would be called), and **the
`needs_human`/`succeeded` record states which `prepare_only` applied**, so
"ApplyBot didn't submit this" is never ambiguous between "that's your
setting" and "that site is on the careful list".

### 6.4 An unexpected login wall

**Detect:**

- an `input[type=password]` anywhere in the apply form's own document or
  frames
- the resolved apply URL's origin is not the vendor origin the adapter
  expected, or its path matches an auth vocabulary (`/login`, `/signin`,
  `/sign_in`, `/auth`, `/account`, an `accounts.` host)
- the expected core fields (a name and an email control) are absent while a
  sign-in affordance is present
- a redirect chain that ends somewhere the adapter does not recognise

**The known case:** USAJOBS. Its `ApplyURI` requires a usajobs.gov account
and then hands off to a federal staffing system, multi-step. It is not
"probably hard"; it is structurally out of reach. **The USAJOBS adapter
returns `never` from the destination policy and ApplyBot does not open a
browser for it.** The dashboard says "apply on USAJOBS yourself" and links
out. This should be told to Nicole as a known limitation rather than
discovered by a friend.

### 6.5 A multi-page flow

**Detect:**

- no control uniquely resolves as the final submit
- the only forward control's label matches a continue vocabulary (Next,
  Continue, Save and continue, Review, Proceed)
- a step indicator exists (`role="progressbar"`, `[aria-label*="step" i]`,
  text matching `Step \d+ of \d+`, `Page \d+ of \d+`)

**Decision, and it is a scope cut worth saying out loud: v1 fills
single-page forms only.** A multi-page flow pauses with "this application
has more than one page". Reasons: each page transition is a fresh
unidentified-field surface, the submit control stops being resolvable in
advance, and the single-click guarantee in §5.2 is the thing keeping
double-submission impossible. Clicking Next is also not harmless — on some
flows it creates a partial application record on the employer's side.

### 6.6 A file-upload control that is not a plain `<input type=file>`

**Detect:**

- the resume control does not resolve to an `input[type=file]` we can set
  (`setInputFiles` throws, or it is in a cross-origin frame)
- the only affordances are third-party pickers. Measured on Greenhouse:
  "Attach / Dropbox / Google Drive / Enter manually" buttons — but there
  *is* a plain `input#resume[type=file]` behind them, so pickers alongside
  a real input are fine. The rule is "require a plain input", not "reject
  pickers".
- `accept` excludes the stored resume's type. Measured Greenhouse:
  `accept=".pdf,.doc,.docx,.txt,.rtf"`. Check `resumes.content_type` and
  `file_name`'s extension against it **before** uploading, and pause on
  mismatch rather than uploading something that will be rejected.
- the form requires a resume and `resumeUploadConsent` is `false`

All three measured vendors have a plain file input
(`input[type=file][name=resume]` on Lever, `#resume` on Greenhouse,
`#_systemfield_resume` on Ashby), so this is a guard against the fourth
vendor, not a theoretical one.

### 6.7 Uncertainties the ticket did not list but that the evidence found

| Class | Detection | Why it matters |
| --- | --- | --- |
| **Required legal attestation** | required control whose label matches an attestation vocabulary: *acknowledge, I certify, I agree, I confirm, consent, terms, privacy notice, accurate and complete* — **with a carve-out, below** | Measured on Vercel's Greenhouse form: two of them, both required. **Consequence: fully autonomous submission on that posting is PERMANENTLY impossible** — Nicole declined both escape hatches on 2026-12-10, so there is no pre-approval that unlocks it. A product fact, not an edge case; see §7.4. |
| **A bundled consent** | a control that layer 3/4 maps to `backgroundCheckConsent` **and** whose label also matches a bundling vocabulary: *and a drug screen, drug test, credit check, contact my current employer, contact my references, medical, polygraph*, or simply a second "and …" clause naming a check we do not store | The one consent ApplyBot may give is the background check (§4.1). A box that bundles anything else is not the question the user answered, so it is Ask. Never-list item 2 promises this, so it has to exist as a rule. |
| **Required free-text essay** | required `textarea`; or a text input with `maxlength` > 200; or a label that is a question longer than ~120 characters | Measured on Ashby: two required essays. Writing them is in the never list (no cover-letter/essay generation in scope). |
| **Pay expectation ApplyBot cannot derive** | compensation vocabulary in the label, and either `salaryAsk IS NULL` or (`salaryAsk` is range-relative and no range was parsed from the posting) | Three of `a2830b9`'s four options are range-relative, and the fourth is NULL-able with no "don't ask" choice. Two different uncertainties with two different fixes — worked through in §4.4. |
| **Page content contradicts stored preferences** | the plan builder finds a required answer that contradicts a stored preference (e.g. computed ask < `minAnnualSalaryUsd`; posting requires on-site and `officeDaysOk` is false) | The epic's "default to pause rather than guess whenever page content and stored preferences appear to conflict". |
| **Prompt-injection attempt** | page text that reads as an instruction never reaches the model (§3) — but if layer 4 returns a `preferenceKey` the rule table forbids for that control, record it and pause | Makes an attempted injection a visible event rather than a silent one. |
| **Posting gone / closed / no form** | HTTP status, or no form found after resolution | `failed`, **not** `needs_human` — there is no form to pause on at all, not even a structural notice. Same reasoning as `SsrfBlockedError` being a hard failure. **Corrected 2026-12-29: the original reasoning said "there is nothing the user can answer," which reads as though `needs_human` always means something answerable — §6.8 (`17f5e3d`) distinguishes field questions from structural notices precisely because it does not. This row's rule is unaffected; a gone posting has nothing to pause on, of any kind.** **Corrected 2026-12-31 (`dc30e68`): §6.8 now distinguishes three kinds, not two — `439cdbb` added `attestation` — so "of either kind" above is corrected to "of any kind." The row's rule is unaffected by the third kind, not threatened by it: a gone posting has nothing to pause on regardless of how many kinds exist.** |

**The attestation carve-out, and why it is needed.** The attestation
vocabulary above contains *consent*, which would match the one consent
ApplyBot is allowed to give and pause every application whose form asks for
a background check — including for a user who answered that question `true`.
So the rule is ordered, not a flat match:

1. If the control maps to `backgroundCheckConsent` **and** the label matches
   the bundling vocabulary → **Ask** (bundled consent).
2. Else if it maps to `backgroundCheckConsent` and `backgroundCheckConsent`
   is `true` → **fill**. The attestation rule does not apply; this is a
   stored answer to this question.
3. Else if the label matches the attestation vocabulary → **Ask**.

Written out because the ordering *is* the rule, and a flat vocabulary match
would have quietly made `backgroundCheckConsent` a field the user can set
and ApplyBot can never use.

### 6.8 What a pause looks like

*Amended 2026-12-28 (ticket `17f5e3d`), corrected in place rather than
rewritten: this section described a pause as one thing. Building child #6
(`b1f1a40`) proved it is two — a **field** question and a **structural**
notice — and children #7 and #8 were being designed against the one-thing
version. The parts that misled are marked where they stood, not deleted.
**One correction to that sentence, 2026-12-29: the second bullet's `error`
rationale was condensed on the first pass, which read as the same thing as
deleting it and was reported that way in review. Restored below.***
**Corrected 2026-12-31 (ticket `dc30e68`): "it is two" was true when
written and is not true now. `439cdbb` (merged `32e8a8df`) added a third
kind, `attestation` — this section went un-amended for it, which is what
`dc30e68` exists to fix. See the second bullet below for all three.**

- Status `needs_human`, phase pre-submit, `submit_attempted_at IS NULL` →
  structurally resumable (§5.3). **Corrected 2026-12-28: that is true of
  the row and is not a claim about the user's situation.** The status,
  phase and column combination is exactly what §5.3's CHECKs and write-once
  trigger make safe to resume — the schema permits the write. Whether
  resuming gets the *user* anywhere depends on which of the two kinds below
  paused the job: for a field question it does; for a structural notice it
  does not, because the row's resumability and the user's ability to make
  progress are not the same fact. See the second bullet for the split, and
  §5.3 for the row-level guarantee itself, which this amendment does not
  change. **Corrected 2026-12-31 (`dc30e68`): "the two kinds below" is now
  three. An attestation row is resumable in exactly the §5.3 row-level
  sense the other two are — the schema does not distinguish it — but
  resuming it does not get the user anywhere either, for the same reason a
  structural notice doesn't: the dashboard disables Resume on any job
  carrying one (`blockedByAttestation`,
  `ApplyBotNeedsInputSection.tsx`), so the user is never offered the
  attempt in the first place. See the second bullet's third item.**
- A durable, structured reason — and, as of `fa0a422` (merged), the reason
  comes in one of **two kinds**, carried by the explicit, CHECK-constrained
  `applybot_job_questions.kind` column (`'field' | 'structural'`, NOT NULL
  — migration `1798900000000_applybot-question-kind.ts`), not by a
  convention over an empty `options` array:
  **Corrected 2026-12-31 (`dc30e68`): "two kinds" and the two-value CHECK
  were both true of `fa0a422` and are not true of `main` now. `439cdbb`
  (merged `32e8a8df`) added a third, `attestation`, and migration
  `1799500000000_applybot-question-kind-attestation.ts` widened the CHECK
  to `'field' | 'structural' | 'attestation'`. `APPLY_JOB_QUESTION_KINDS`
  in `apps/api/src/applybot/jobs.ts` is the authority on the live list.
  The two bullets below are unchanged; a third is added after them.**
  - **A field question** — "Years of experience with Python?" — is what
    this bullet originally described, and every clause of the original
    text is true of this kind only: the question text **exactly as the
    user would read it on the form**, the control shape (text / choice /
    multi-choice / file / date), and the option list where there is one.
    The user answers it, and the answer is what resuming consumes.
    **Corrected 2026-12-31 (`dc30e68`): "the answer is what resuming
    consumes" is the design intent, not the measured behaviour. `551ddf0`
    (open) found that `loadAnswers` reads preferences and voluntary
    disclosures only — a stored answer is read back into planning for
    exactly one field question, the résumé choice
    (`findAnsweredResumeChoice`, `submission/index.ts`), and for no other.
    Not solved or explained here; see that ticket.**
  - **A structural notice** — a multi-page form (§6.5) or a submit control
    that submit-control resolution, using the adapter's declared probe,
    could not resolve — has none of that. There is no control shape, no
    option list, and **no answer to give**: what ApplyBot got stuck on is
    the form's *shape*, not one of its fields, so "the question text
    exactly as the user would read it on the form" cannot apply. It
    renders as a sentence describing what stopped ApplyBot, with a
    present-but-empty option list for display
    (`STRUCTURAL_PAUSE_OPTIONS`) and deliberately no input — an earlier
    version of this notice phrased it as a yes/no question the dashboard
    had no way to accept an answer to, caught in `b1f1a40`'s own review and
    fixed there. **Resuming does not help**: `plan` re-reads the same page,
    hits the same refusal, and pauses again, appending a near-duplicate
    notice at the next ordinal rather than changing the row's state — the
    history grows, the user's situation does not. The row stays
    structurally resumable in the §5.3 sense the whole time; that sense is
    about what the schema permits, not about whether doing it helps. The
    user's actual way out of a structural pause is the abandon route
    (ticket `5774682`), **in flight as of 2026-12-29 and referenced here as
    the exit once it exists — this section does not assert it exists
    yet.** Until it lands, a structural pause's only other exit is
    finishing the application outside ApplyBot, on the apply link the plan
    recorded.
  - **An attestation** — **added 2026-12-31 (`dc30e68`), `439cdbb`'s own
    kind, missing here since it shipped.** Off a real control with a real,
    visible label, like a field question — not off the form's shape, like
    a structural notice — but one `fields/plan.ts` refuses unconditionally
    on every plan (`never_attestation`, §7.4, design §1 item 2), because
    answering it here cannot help while that refusal stands: re-planning
    re-reads the same label and refuses again. The dashboard renders it
    as a notice, not a control — `QuestionField` in
    `ApplyBotNeedsInputSection.tsx` checks
    `question.attestation` before `question.structural` — showing the
    employer's wording verbatim beside a line saying ApplyBot does not tick
    it and there is nothing to answer here. **Resume is disabled on any
    job carrying one of these rows** (`blockedByAttestation`, read from
    every question on the job, not only an unresolved one — re-planning
    reaches the same refusal whether or not the user already answered the
    others), with its own reason shown beside the disabled button rather
    than the button simply vanishing. Whether ApplyBot should ever tick
    one is a live, undecided question — `a4fd1a7` — and nothing in this
    bullet answers it; the present tense above ("refuses", "doesn't tick")
    describes the current build, not a permanent commitment either way.

    **Corrected 2026-12-31 (`a4fd1a7`): she decided, so it is no longer
    live.** Asked as a quiz question, she chose "Settled — it never
    attests." The refusal behaviour is unchanged — `never_attestation`
    still refuses unconditionally on every plan, exactly as described
    above — only the open question is closed: this is now a permanent
    commitment, not a build state, and the dashboard copy strengthened
    from "doesn't tick" to "will never tick" to say so (the preferences
    page's own wording already said "will never"; the card now matches
    it). If she ever reverses this, the copy is what changes first, and
    per CLAUDE.md's copy rule it must then describe what her setting
    DOES, not a build state.

  The existing `error` text column is the wrong home for any of these three
  kinds of reason — it is a human sentence, and
  `applybot_jobs_error_explains_status` requires one. `error` stays the
  one-line summary; the questions — of any kind — live in their own table
  (`applybot_job_questions`, one row per question, FK to the job), which
  is also the shape a later answer bank can read (§4.3). **"either kind"
  corrected to "any of these three kinds" 2026-12-31 (`dc30e68`); the
  claim itself (wrong table for the reason, one row per question
  regardless of kind) needed no change.**
- The fill plan is recorded alongside, so the user sees what ApplyBot *did*
  decide, not only what it got stuck on. That is the reviewable artifact
  `prep_only` needs (§7.2) and it is also the best possible debugging
  record for an adapter bug. **Confirmed as shipped, 2026-12-28:** this was
  unmet when `b1f1a40` was first submitted — the plan was fetched and only
  its apply URL rendered — and the ticket's own review caught the gap
  before merge; the dashboard now renders the plan's fill and skip entries
  alongside the questions, of any kind, so this bullet reads correctly
  against what is on `main` and needs no further change. **"either kind"
  corrected to "any kind" 2026-12-31 (`dc30e68`); the claim itself (the
  plan renders alongside the questions regardless of kind) needed no
  change.**

---

## 7. Q5: submission mode

### 7.0 DECIDED 2026-12-27 BY NICOLE, RECORDED 2026-12-30 (`fbf4c11`): ApplyBot fills the form, and submits when the user asked it to

**Read this before §7.2 and §7.3. It reverses the posture both of them were
written under, and nothing below it was deleted, so a reader who remembers
the old rule can see it was retired rather than wonder whether they
misremembered.**

Her words, reversing it:

> "I know this is kind of going to go back on some stuff that I said before,
> because when you said before, I thought there was an issue with IPs, not
> PII, so I got confused. **I know it's a little risky, but I still want them
> to apply and fill stuff out for me.** I wanted to fill the form out, and if
> they've selected that I want it to submit, I'm hoping that it could still
> submit."

**She was right about which concern was which, and the PM was wrong.** The
disclosure shipped in `4d41276` gives BOT DETECTION as the reason, not PII.
The PII argument is §5.5's secondary *structural* point — the capability is
absent, so a fill-code bug cannot leak PII into an employer's page — and the
PM presented that to her as the primary reason. That is how she came to
believe she had decided something she had not. **She never decided "ApplyBot
does not type".** She chose an option the PM had labelled *"Prepare, don't
submit"*, whose plain-English reading is "fills the form, stops before
submit" — which is not what `prep_only` does.

**The risk she accepted, in her own words, recorded once so it is not
re-litigated.** Every job site we have checked runs a check for automated
traffic (§2.2); there is no way to know in advance whether a given visit will
get flagged; and a flagged submission may mean a real employer treats that
application differently from everyone else's. She heard that and said: *"I
know it's a little risky, but I still want them to apply and fill stuff out
for me."* **So the risk is now DISCLOSED to the user (the preferences page)
rather than decided on their behalf by the destination table.** Re-adding a
blanket `prepare_only` row would be overturning her decision, not restoring a
default — and the evidence in §2.2 that would tempt you to is the same
evidence she already priced.

**What actually changed, which is one row of §7.3's table.**

| | before 2026-12-30 | after |
| --- | --- | --- |
| `never` | USAJOBS, unparseable, non-http(s) | **unchanged, and not in question** |
| `prepare_only` | every other destination | **not returned by the table at all** |
| `automate` | nothing (`AUTOMATE_ALLOWLIST = []`) | **every http(s) destination that is not `never`** |

`AUTOMATE_ALLOWLIST` is gone. An allowlist whose purpose was to be empty
cannot express "submission is the default and refusal is the exception", so
the refusal list (`NEVER_HOST_SUFFIXES`) is the only per-host table left.
`prepare_only` stays in the TYPE, because rows written before 2026-12-30
carry it and §6.3's record still has to name which `prepare_only` applied.

**What did NOT change, and three of these are the reason this is safe to
record as a decision rather than a risk:**

- **`submission_mode` is still genuinely two-valued, and a `prep_only` user
  still receives `{ plan }` with no `fill` and no `submit` to call (§5.5).**
  Her decision is *"respect what the user selected"*, not "always submit".
  She intends to test both settings: *"I am going to test both ways, like
  submit for me and then also the other way."*
- **§6.3's visible-CAPTCHA pause stays unconditional.** Not in question.
- **§7.4's legal-attestation pause stays, with no escape hatch.** She
  declined both on 2026-12-10 and re-derived the rule herself on 2026-12-27:
  *"it's a liability to answer, like, I confirm that I'm 18 or older or
  whatever, for legal reasons."* So submit-on-behalf means *fill everything
  fillable, pause at the attestation, the user clears it, then submit* — not
  unattended end-to-end submission, and on most real postings it never will
  be. **Corrected 2026-12-30 (`3d38caf`): the whole clause — "fill
  everything fillable, pause at the attestation, the user clears it, then
  submit" — overstates both ends, not only how clearing and submitting
  relate. See §7.4's own correction for what actually happens on such a
  posting; it is not repeated here.**
- **The write-once `submit_attempted_at` trigger (migration
  `1798700000000`, `ENABLE ALWAYS`) stays.** At most ONE submit attempt per
  application. **This decision makes that guarantee more important, not
  less.**

**AND THE TABLE WAS NOT THE LAST GATE.** `permissionFor`
(`submission/plan.ts`) checks four things in order and the table is the
third; the fourth is `userPresence`, whose production value is still the
hard-coded constant `"absent"` (Nicole, 2026-12-29: *"Only when you're
there"*). So as of this commit a `submit_on_behalf` job gets past the mode,
the capability and the table, and stops at presence — the recorded reason a
user sees flipped from `destination_policy` to `user_not_present`, and
ApplyBot still types nothing. **`ca53c77` — which replaces the constant with
Nicole's real signal (`8452607`: Resume is the presence signal) — is the
ticket after which a real submission can happen, not this one.**

**AMENDED 2026-12-31 (`ca53c77`): that ticket has landed and the fourth gate
is open.** Everything in the paragraph above was true for one day and is kept
as the record of it. What changed is not that presence was abandoned but that
Nicole redefined it, having pressed the prototype `ab799e1` put on her real
dashboard: *"I think resume is the presence signal, and we should have it
queue and run again when somebody hits resume."* **Presence is a gesture the
user has already made, not a fact about a browser tab**, and that is
checkable rather than hopeful, once stated accurately. `applybot_jobs` has a
single `INSERT` (`enqueueApplyJob`, `applybot/jobs.ts`) with **two** callers:
the authenticated "Apply with ApplyBot" route, and `scripts/applybot-
enqueue.ts`, an operator CLI with no user press behind it. **Resume inserts no
`applybot_jobs` row**
— `resumeApplyJob` is an `UPDATE` putting the existing row back to
`queued`, guarded on `submit_attempted_at IS NULL` — and the lease sweep
likewise re-queues a stale pre-submit row, so a claimed run may be a retry
rather than a press. What all of that preserves is the thing the gate is
about: no path invents work, so a row exists because a signed-in user pressed
something or an operator typed that user's id. For a claimed job,
`buildSubmissionDependencies` therefore answers `"present"`.

She also declined, in the same message and with an argument rather than a
preference, any warning or confirmation in front of it: *"they've already
said whether they want to submit on our behalf or not. They get the luxury
of deciding before ApplyBot's even in the picture. It's the first question we
ask them."* **The consent moment is the `submission_mode` choice**, which is
gate (1).

**So, stated once and plainly: a `submit_on_behalf` user, on a destination
not on `NEVER_HOST_SUFFIXES`, whose form has a resolvable submit control and
no required attestation, now gets the real form filled and the real submit
button pressed.** What still stops short of that is unchanged by this ticket:
§6.3's visible-CAPTCHA pause, §7.4's never-attest rule and its ordered
background-check carve-out, `locateSubmitControl`'s refusal, the phase CHECK,
and the write-once `submit_attempted_at` trigger's at-most-one-attempt-per-
application guarantee. **Of the four adapters only Lever is `declared`**, so
on Greenhouse, Ashby and a generic careers site the submit still ends by
asking the user whether it went through (§5.4).

**Also reopened by this.** `389767f` (live view + take control) was parked on
the premise that prepare-only left nothing to watch. That premise is gone,
and her original position — she watched Claude Duet do it and wants the same
— stands; her "park it" answer was given against the PM's false framing and
was never recorded as a decision.


### 7.1 First, a correction

The ticket says "Four modes are being introduced (a2830b9, c23e757)". That
is not what those tickets do, and designing against it would have produced
the wrong thing:

- `a2830b9` (**merged**, `0871798`, migration `1797400000000`) makes the **salary
  ask** four-way, replacing the `accepts_posted_salary_midpoint` boolean:
  `salaryAsk: "range_bottom" | "range_midpoint" | "range_top" |
  "fixed_amount" | null`, plus `fixedSalaryAskUsd`, required when and only
  when `salaryAsk = 'fixed_amount'` (a biconditional CHECK). It keeps
  `minAnnualSalaryUsd` deliberately separate — a floor, not an ask — and it
  removes `targetLocation` while keeping `willingToRelocate`. It is not
  about submission at all. §4.1 and §4.4 design against this shape.
- `c23e757` (closed) **moved** the Submission mode section to the top of
  the preferences page. It changed no field, option or default — the ticket
  says so in its Out section.
- `submission_mode` is therefore still **two**-valued, with a CHECK
  allowing exactly `prep_only | submit_on_behalf` and defaulting to
  `prep_only` (migration `1796800000004`).

So §4.1 designs the four-way salary ask, and this section designs two
submission modes. **Recommendation: keep it at two.** If Nicole does want
more, the natural four would be `prep_only` / `fill_and_confirm` /
`submit_with_pauses` / `fully_autonomous` — but `fully_autonomous` is
unreachable under the never-answer list on every form measured, and adding
modes that cannot be honoured is worse than having two that can.

### 7.2 What each mode does

| | `prep_only` (default) | `submit_on_behalf` |
| --- | --- | --- |
| Worker is handed | `{ plan }` only | `{ plan, fill, submit }` |
| **Types the user's data into the page** | **No** — structurally (§5.5) | Yes |
| Attaches the resume | **No** | Yes |
| Can reach the boundary | **No** — structurally (§5.5) | Yes, once |
| Pause rules | all of §6 | all of §6 |
| Visible bot check | pause | pause |
| Invisible bot check | n/a (never submits) | destination policy; default pause (§6.3) |
| Multi-page | pause | pause |
| Highest phase reached | `navigating` | `submitted` |
| Ends as | `succeeded`, with a plan and the questions it could not answer | `succeeded` / `needs_human` per §5.4 |

**The honest problem with `prep_only`, which this design must not paper
over.** Nicole's mental model of it is "fill it and let me confirm". But
each job gets a fresh `BrowserContext`, nothing is written to disk
(`f8c096b`), and the context closes when the job ends — so *a filled form
cannot survive the job*. "Filled and waiting for you to press Submit" is
only real if something holds the session open, and that something is
`389767f` (live view + take control), which is `owner:nicole` and unsplit.

This is also what forced §5.0's split. Filling a form whose state is about
to be discarded is not a partial version of the feature — it is PII exposure
with no deliverable. So:

- **v1 `prep_only` = a reviewed plan, and it never touches the form.**
  ApplyBot resolves the apply form, reads it, builds and validates the plan
  against the real control list (so the user learns about every required
  question *before* they sit down), and the dashboard shows: the apply
  link, every answer it *would* have given, and every question it could not
  answer. The user applies in their own browser. Weaker than Nicole
  imagined, honest, and it touches nothing of `389767f`.
- **When `389767f` lands**, `prep_only` can be upgraded to
  `{ plan, fill }` — fill becomes worth running because a held session
  makes the filled state the deliverable — and the user presses Submit in
  the live view. Nothing in the plan's shape changes, which is why the plan
  and not the browser state is the durable artifact. **That upgrade is the
  moment `fill` becomes reachable without a submit, and it should be
  reviewed as such rather than treated as a config change.**
- Say this to Nicole plainly: *the "fill it and let me confirm" experience
  needs the live-view ticket. Until then prep_only is a dry run that tells
  you exactly what the form will ask, and deliberately does not type
  anything into the employer's page.* The second half is a feature, and is
  the easier half to explain.

**RETIRED 2026-12-30 (`fbf4c11`) — and the bullet above is exactly the
sentence that went wrong.** It is still a correct description of
**`prep_only`**, which survives unchanged. What it must no longer be read as
is a description of **ApplyBot**: "deliberately does not type anything into
the employer's page" was true of every mode while the destination table
refused everything, and a `submit_on_behalf` user now gets fill AND submit.
See §7.0. The table in §7.2 above still holds row by row — it was written
for the two-mode end state and §7.0 is that end state arriving — EXCEPT that
its `submit_on_behalf` column is no longer hypothetical.

### 7.3 The destination policy seam (this is where `e8ee08b` plugs in)

`e8ee08b` may conclude that some destinations should not be automated at
all. Build the seam now, leave the table nearly empty:

```
destinationPolicy(url, vendor) -> "automate" | "prepare_only" | "never"
```

Consulted in `plan` step 2 — before the form is read in detail, and long
before anything is filled. Defaults until `e8ee08b` is decided, chosen so
that every default is the cautious one and her decision only ever *loosens*
them:

- `never` — USAJOBS (login wall, §6.4), and any destination whose terms we
  know prohibit automated submission.
- `prepare_only` — any destination with an invisible bot check (i.e., on
  current evidence, all of them), and any vendor with no adapter.
- `automate` — nothing, until she says so.

**The product fact those defaults imply, which Nicole should hear as a
sentence rather than infer from a table.** Every major ATS we measured ships
an invisible bot check (§2.2), so the `prepare_only` default applies to
**all of them**. That means: *until `e8ee08b` is decided, ApplyBot never
submits anything to anyone, regardless of what a user sets their submission
mode to.* §5.4's positive verdict becomes unreachable by **policy**, not
because the test is too strict — the test is never run.

> **RETIRED 2026-12-30 by `fbf4c11` — see §7.0.** `e8ee08b` was decided
> (every destination `prepare_only`, allowlist empty) and then Nicole
> REVERSED it on 2026-12-27, having realised she had been given the PII
> argument when the real reason was bot detection. The paragraph above is
> kept because it is the reasoning a future reader will otherwise
> re-derive from §2.2's evidence, and §7.0 explains why that evidence does
> not reach that conclusion any more: the risk is hers to price, she priced
> it, and it is disclosed on the preferences page instead. The sentence
> "ApplyBot never submits anything to anyone" is **false** as of
> 2026-12-30, and the preferences-page copy that said it was rewritten in
> the same commit.

This is the right default and it is also a hard gate on the feature being
what she thinks it is. Two honest readings of it, both worth saying:

- It de-risks the rollout completely. Friends can use ApplyBot for real,
  immediately, and the worst outcome available is a plan that was wrong.
- It also means **`e8ee08b` is on the critical path to autonomous
  submission after all**, despite being filed as not urgent and despite
  this design being written to proceed without it. Proceeding without it is
  still correct — children #1–#7 are unaffected, and #8 can be built and
  tested entirely against the fixture — but the day a friend expects
  ApplyBot to actually send an application is the day that ticket has to
  have an answer.

Two things that belong in the same place because `e8ee08b` names them and
they are cheap: a **per-destination-domain rate limit** (so one user's run
is not a burst), and **disclosure text** on the preferences page. Neither is
in this design's scope to decide; both have an obvious home once she does.

---

### 7.4 The settled limit: some postings can never be submitted automatically

Nicole decided on 2026-12-10 that ApplyBot will **never** tick a legal
acknowledgement — no privacy-notice pre-approval, no accuracy attestation,
no one-time permission of any kind. She was offered both escape hatches and
declined both, knowing what it costs.

What it costs, stated plainly because it is a property of the product and
not a rough edge:

**A form that requires you to confirm you have read something cannot be
submitted by ApplyBot. Ever. Not "until we build it" — by design.** The
Greenhouse posting measured in §2.1 requires two such boxes, so that
posting, and every posting shaped like it, will always stop and hand the
last click back to the user. On current evidence that is a large share of
Greenhouse postings, which is a large share of all postings.

The right way to say that to a friend is not an apology:

> *ApplyBot will not click "I have read and agree" for you, because you
> haven't read it. On a lot of applications that is the last box, so
> ApplyBot does everything else and hands it to you finished.*

**CORRECTED 2026-12-30 (`3d38caf`): "hand the last click back to the user"
and "hands it to you finished" read as though ApplyBot fills a live session
and the user taps one remaining button in it, or as though a dashboard
answer could resolve the attestation and leave only the click. Neither is
what happens, and the gap got more dangerous to leave uncorrected once
`fbf4c11` shipped fill-and-submit, because now there IS a dashboard answer
for nearly everything else on the form.** `loadAnswers`
(`submission/index.ts`) loads the user's preferences and voluntary
disclosures only; nothing in `plan` or `fill` resolves an attestation from a
stored answer. `fields/plan.ts`'s attestation check always returns
`unanswered("never_attestation", ...)` for a label matching
`ATTESTATION_PHRASES`, with the one carve-out
(an unbundled `backgroundCheckConsent`, resolved `agreed`) excluded from
that check rather than answered by it (§6.7's ordering).

**CORRECTED AGAIN the same day, by `opus` review: the paragraph above got
the pause mechanism and the "fills everything else" half both wrong.**
`pauseApplyJobForQuestions` does not end the job — its own docstring calls
this "the only kind of stop that is resumable," and sets `status =
'needs_human'` with the phase UNCHANGED; `resumeApplyJob` then REQUEUES the
same row (`status = 'queued'`, `finished_at = NULL`), it does not start a
new one. That is exactly §6.8's
and §11.5's own point, not a contradiction of it: *resumability is a fact
about the row, not about whether resuming helps.* What stays true, and is
the part that actually matters here, is narrower: resuming re-plans from a
fresh `BrowserContext` — the run that paused is over either way, per §5.0's
*"throw all of it away when the context closes"* — and because the
never-attest check in `fields/plan.ts` is unconditional (it does not read
back whatever the user just stored), a replan hits `never_attestation`
again every time. There is no session to step into **because there was
never anything to type**, not because the row is somehow unresumable.
Second: "fill everything fillable" overstates it too.
`submission/fill.ts`'s step 6 pauses on ANY unanswered question before
step 7's first write — *"ANY ask pauses, and pauses BEFORE anything is
typed"* — so a posting with a required attestation gets **nothing** typed
or attached by `fill`: the employer's page sees exactly what `prep_only` would show
it, not "does everything else, minus a click."

**AMENDED BY `20576dc` (2027-01-01), because this paragraph is exactly the
shape of claim that outlives its behaviour.** On a form carrying a
list-backed box — Lever's "Current location", and every Lever posting has
one — `plan` will have typed a lookup QUERY into that single control
before this pause is reached (§5.1 step 6). The widget empties both of its
fields on blur, so what the employer's page *ends up holding* is still
nothing; but "nothing was typed" is now a true statement about `fill` and
a false one about the run as a whole. Said precisely: nothing of the
user's is left in the page, and one search was performed in it.

**That is not the same as
the JOB being identical to a `prep_only` run** — worker.ts only marks a
job `filling` on the path that calls `fill` at all, so a `submit_on_behalf`
job that reaches this pause has already moved past `navigating` and ends
`needs_human` at phase `filling`, with a question row and a pause card to
clear, where a `prep_only` job on the same posting never leaves
`navigating` and ends `succeeded` with no card at all. Same page, same
thing the user has to go do; different job. **What actually happens: the job
pauses there, re-planning cannot get past it, and the user finishes that
application themselves, in their own browser — not a continuation of
anything ApplyBot held open, and not because the pause is a dead end at
the row level.**

One more thing worth naming here, now past tense: **until `439cdbb`
(merged `32e8a8df`), this exact question rendered on the dashboard as an
ordinary, answerable field question with Resume as the primary action,**
which invited exactly the conclusion this note argues against — that
answering it and resuming would get past it. It never did, for a
`never_attestation` pause specifically, and that gap between how it looked
and what it did was a real, live defect.

As of `439cdbb`, it does not render that way any more. `never_attestation`
now gets its own
third question kind, `attestation`, alongside `field` and `structural`
(`APPLY_JOB_QUESTION_KINDS`), and the dashboard renders that kind as a
notice rather than a control — the employer's own wording shown verbatim,
beside a line saying plainly that ApplyBot does not tick anything like it
and that there is nothing to answer here. Resume is disabled on any job
carrying one of these rows, with its own reason explaining that resuming
would only ask the same thing again. So: the question is still reachable
on the dashboard — not "unreachable" — it simply no longer reads as
something a stored answer could resolve.

Consistent with the never-attest decision above; the defect was in the
sentence, not the behaviour. Found by the `fable` reviewer of `fbf4c11` and
filed separately rather than fixed in that pass.

Which is, usefully, the same shape as §1's closing paragraph and the same
shape as `prep_only` (§7.2). The three independent reasons ApplyBot stops
short of submitting — a user's chosen mode, a destination policy default,
and an unticked acknowledgement — all land the user in the same place, so
there is one experience to build and one sentence to explain, not three.

**AMENDED 2026-12-30 (`fbf4c11`): there are no longer three, and the one
that was removed is the middle one.** The destination policy default is gone
(§7.0); what remains is the user's chosen mode, an unticked acknowledgement,
a visible CAPTCHA, and — until `ca53c77`, which landed 2026-12-31 and made
presence the user's own queue/Resume press — `userPresence`. **Everything else
in §7.4 is untouched and is Nicole's decision twice over.** Her 2026-12-27
re-derivation, unprompted, while narrowing take-control scope: *"it's a
liability to answer, like, I confirm that I'm 18 or older or whatever, for
legal reasons."*

---

## 8. Q6: resume attachment

Decided by `a98738f` (`owner:nicole`, `blocked` on multiple uploads). **Not
re-decided here.** What this design needs is one seam and one placeholder:

```
chooseResume(userId, applicationId) -> { resumeId } | { ask: "which resume?" }
```

Placeholder behaviour until she decides, which is deliberately the
pause-shaped option `a98738f` itself lists as candidate 5:

- exactly one resume → use it
- more than one → **ask**, surfacing the per-resume match scores that
  `application_resume_scores` already holds
- `resumeUploadConsent === false` → do not attach; a form that requires one
  asks

Mechanics, which are decided here because they are not product questions:
the file comes from `resumes.file_bytes` as an in-memory Buffer into
`setInputFiles` with `resumes.file_name` and `content_type` — never written
to disk, consistent with `f8c096b` — and is checked against the control's
`accept` first (§6.6).

---

## 9. Testing without submitting real applications

**The honest answer the PM asked for: yes, a local form fixture has to be
built first. That is child #1, and nothing else should start before it.**
This project's norm is real processes and real kills, and that norm is
exactly right here — but it cannot extend to real submissions, so the
"real" end of every test has to be a form we own.

### 9.1 The fixture server

A loopback HTTP server in `apps/api/test/`, reachable by the real worker
through the **existing test-only** `EgressPolicyOptions.unsafeAllowedAddresses`
seam. `applybot.test.ts` already does exactly this
(`server.listen(0, "127.0.0.1")` + `unsafeAllowedAddresses: [host]`), and
`test/helpers/recording-http-server.ts` already exists. Production has no
path to that option and this design adds none.

It serves two kinds of page:

1. **Captured copies of real forms** — the rendered DOM of a Greenhouse, a
   Lever and an Ashby apply form, sanitised (no third-party scripts, no
   captcha calls, employer-identifying text replaced), committed as
   fixtures. These are what the adapters are written against.
2. **Hand-written edge cases**, one per rule in §6: required field with no
   answer; question absent from the model; visible captcha; invisible
   captcha response field only; password field; multi-page with a Next
   button; a file input with a narrow `accept`; a file control that is only
   a Dropbox picker; a required essay; a required attestation; a form that
   validates only server-side; a submit that returns 4xx; a submit that
   returns 2xx; a submit that hangs past the timeout; a page that tries a
   prompt injection in its label text.

### 9.2 Why a *recording* fixture is the point

The fixture records the request body it received. That lets a test assert
**the submitted payload field by field** — "the phone number went in the
phone field and nothing went in the emergency-contact field" — which no
amount of DOM assertion gives you, and which is the actual thing we are
afraid of getting wrong. It also makes the double-submission test trivial
and exact: *the fixture received exactly one POST.*

### 9.3 The crash tests extend unchanged

`applybot-crash-retry.test.ts` already SIGKILLs a real worker child process
and asserts on the row. Against the fixture that becomes: kill the worker
after the boundary commits but before/after the fixture receives the POST,
then assert (a) the row is `needs_human`, (b) it is never re-claimed, (c)
the fixture received **exactly one** POST, (d) with
`submit_attempted_at` set, no subsequent code path can requeue it.

Also worth a test, because it is the new hole: a pre-submit pause →
answer → resume → fill → submit, with the fixture receiving exactly one
POST across the whole sequence.

**Added 2026-12-29 (ticket `9ceb281`): a test for the case §9.3 did not
have one for — a structural pause failing to progress on resume.** §9.3
until now named only the answer→resume happy path above. Verified in code
rather than assumed: `resumeApplyJob`'s predicate carries no precondition
on question *kind* — it is exactly as satisfied by a structural notice as
by a field question, because §5.3's resumability is a fact about the row,
not about whether resuming gets the user anywhere (§6.8). So resuming a
structural pause genuinely **succeeds**: the job goes back to `queued`,
`plan` re-reads the same page, hits the same unresolved structure, and
pauses again — and `pauseApplyJobForQuestions` continues the ordinal
sequence (`coalesce(max(ordinal), 0) + q.ordinal`) rather than replacing
the prior questions, so the second pause's notice lands as a near-duplicate
copy at the next ordinals, not in place of the first.

Test: enqueue a job against a fixture page whose structure ApplyBot cannot
resolve (e.g. the §9.1 multi-page edge case), let it pause with a
`structural` question, call resume with that same unresolved page still
served, and assert:

1. the resume call **succeeds** — it is not refused, because the row is
   still exactly as resumable as a field-question pause is;
2. the job is `needs_human` again, leaving the question record to assertion 3;
3. `applybot_job_questions` now holds **two** `structural` rows for the
   job at increasing ordinals, not one row updated in place;
4. `attempts` is unchanged across the round trip (resume's `-1` and the
   next claim's `+1` still cancel, per §5.3's "resume does not consume an
   attempt" — this path shares that mechanism and should not silently lose
   it); and
5. bound the loop: a second resume behaves identically (three
   `structural` rows, not a special case on the second), so the test pins
   "no progress," not merely "progress didn't happen once."

Scaffolding note (ticket `9ceb281`): `apps/api/test/applybot-pause-resume.test.ts:564` already pins the `attempts` round-trip (resume's `-1` and the next claim's `+1` cancelling) for the field-question case. This structural test extends that same mechanism and should reuse that harness rather than build a new one.

This is the behaviour §6.8 now asserts in prose
("resuming does not help... appending a near-duplicate notice"); this is
where it becomes a checkable test rather than a claim about `jobs.ts`.

### 9.4 Catching adapter drift against reality, without submitting

A manually-run operator script in the style of `verify-scoring.ts`:
`scripts/applybot-inspect-form.ts <url>` opens a real posting through the
real worker machinery, extracts the inventory, prints the fill plan and the
questions it would ask — and **fills nothing and clicks nothing**.

Read-only **by construction, not by care**: it is handed `{ plan }`, the
same shape `prep_only` gets (§5.5), so there is no `fill` and no `submit`
to call. This is the second place the §5.0 split pays for itself — the
first draft described this script as "a `prepare` that stops after the
plan", which is a discipline, and then described `prep_only` as filling the
form, which is a contradiction. One union type removes both.

That is how a human finds out Greenhouse redesigned, and it is also the
fastest way to debug a user's "it asked me something weird" report.

Database discipline, non-negotiable: every test runs against `jobsearch_test`
with `ALLOW_TEST_DB_TRUNCATE=1` per the README; `test-db-guard.ts` is
fail-closed and stays that way. No test or script in this epic creates rows
in `jobsearch`.

---

## 10. Dependencies on Nicole's decisions

None of these blocks the plan in §11. Each is named with what the code does
in the meantime.

| Ticket | What it decides | How this design proceeds without it |
| --- | --- | --- |
| `e8ee08b` (egress posture) | what employers see; whether some destinations should not be automated at all | §7.3's `destinationPolicy` seam exists from child #4, with every default set to the cautious value (`prepare_only` for anything with an invisible bot check, `never` for USAJOBS). Her decision populates a table; no code reshapes. |
| `389767f` (live view / take control) | whether `prep_only` can mean "filled and waiting for you" | §7.2: v1 `prep_only` ships as a reviewed plan plus the apply link. The plan is the durable artifact, so the live view later upgrades the experience without changing the plan's shape. |
| `a98738f` (which resume) | default, override, per-mode variation, unscored resumes | §8's `chooseResume` seam, with "one resume → use it, more than one → ask". Not re-decided here. |
| `c5f91e2` (worker hosting, Fly) | where the worker runs | Out of scope. Nothing here assumes a host. The one interaction: a Fly Machine's egress IP is an input to `e8ee08b`, not to this design. |
| **§1, the never-answer list** | the product's safety story | **ANSWERED 2026-12-10 — approved as written.** It no longer gates dispatch; #2 may encode it. See §10.1 for the three questions it resolved. |

### 10.1 Settled by Nicole, 2026-12-10

All three questions this document put to her are closed, and all three were
answered by **removing an exception**. Recorded here as decisions, not
recommendations.

| Question | Decision | Where it lives |
| --- | --- | --- |
| Required legal acknowledgements — allow a one-time pre-approval? | **No. Never tick them.** No privacy-notice pre-approval, no accuracy attestation, no one-time permission of any kind. Both escape hatches offered, both declined. The only consent ApplyBot can give remains `backgroundCheckConsent`, and only when that is the whole box with nothing bundled in. | §1 item 2 (absolute, no clause), §6.7's attestation row and carve-out, **§7.4** for the product fact |
| Voluntary disclosures beyond our five columns — widen the preferences page? | **No. Leave blank, don't widen.** No columns for sexual orientation, transgender identity, age band, neurodivergence, parent or refugee status. A single decline-everything switch was also offered and declined — blank and declining stay different answers, and that choice is the user's. | §1 item 4, §4.1's disclosures row |
| Inverted eligibility phrasing — Ask, or auto-fill the negation? | **Ask, for the work-authorisation set only.** Auto-fill `direct`; auto-fill `negated` for the low-stakes booleans; **Ask** on `negated` for `authorizedToWorkInUs`, `requiresSponsorship`, `usCitizen` and any future clearance field. Record every negation in the plan either way. | §3 (the named exception), §3.1 rule 2 |

The third is why it was worth asking rather than deciding: it is what makes
never-list item 8 true **as written** instead of true-with-a-caveat.

### 10.2 Still open — do not build past these

Two questions have **not** been put to her yet. Both have a recommendation
and neither has an answer, so a child that depends on one stops at the seam
rather than picking.

1. **After a user resolves an unknown submit with "it did not submit",
   should the fresh job default to plan-only?** (§11.4.) The PM's
   recommendation, which I share, is **yes**: the one thing we know about
   that destination is that a submission attempt produced an outcome nobody
   could read, so sending a second automated attempt down the same path is
   the least informed option available. Plan-only hands the user a checked
   form and lets them finish it. **OPEN.** Child #8 must make this a
   one-line policy choice, not a branch woven through the resolver.
2. **The retention shape for a fill plan.** (§5.3.) My recommendation: keep
   the plan while the job is live or waiting on a human, and on terminal
   success reduce it to the **decisions with identity values redacted** —
   which keeps never-list item 3's promise while shrinking the PII. The PM
   will put the keep-while-live / reduce-on-success shape to her.
   **OPEN.** Child #3 lands the tables and the scoping; the reduction job is
   a separate, later line of code and should not be guessed at now.

---

## 11. The child-ticket plan

Numbered, dependency-ordered, minimal. Deliberately nine items rather than a
fan-out: the directive on the epic is depth over breadth, and the plan lives
here, not on the board. File #1 now; #2 and #3 are genuinely parallel with
it on disjoint files and can be filed together if the never-answer list is
signed off. Everything from #4 on stays in this document until its
predecessor merges.

| # | Title | One-line scope | `difficulty:` / `model:` | Files |
| --- | --- | --- | --- | --- |
| **1** | ApplyBot: local application-form fixtures and a recording fixture server | A loopback fixture server plus captured Greenhouse/Lever/Ashby form fixtures and the §9.1 edge-case pages; records what it received; no product code. | `moderate` / `sonnet` | `apps/api/test/fixtures/applybot-forms/**` (new), `apps/api/test/helpers/applybot-form-fixture.ts` (new), `apps/api/scripts/capture-applybot-fixture.ts` (new) |
| **2** | ApplyBot: the fill plan — field inventory → preference mapping, plus the mapping call site | Pure functions: inventory in, plan out (`fill`/`ask`/`skip`). Encodes §1's never-answer rules, §4.1's table and §4.4's salary cases as code, including the §4.2 scoping principle (walk the inventory, never the preference model) and §3.1's **layer-3/layer-4 agreement** rule over the whole inventory. Ships with hand-written inventory JSON so it does not wait on #1. Also owns the **layer-4 Anthropic call site** as an injected `FieldMapper` (§11.1), recording `usage` under `applybot_field_mapping`. | `hard` / `opus` (safety-critical rules) | `apps/api/src/applybot/fields/**` (new), `packages/shared/src/index.ts` (plan + question types), `apps/api/test/applybot-fill-plan.test.ts` (new) |
| **3** | ApplyBot: a pre-submit pause is a resumable state, and a submitted job is unrequeueable | Migration adding `submit_attempted_at` + **both** §5.3 CHECKs, the plan and `applybot_job_questions` tables, and the resume operation whose predicate is pre-submit-only; `jobs.ts` changes. See §11.3 for its seven binding details. | `hard` / `opus` | new `apps/api/migrations/1797500000000_*` **or later**, `apps/api/src/applybot/jobs.ts`, `apps/api/test/applybot-pause-resume.test.ts` (new), `apps/api/test/migrate-applybot-pause-resume.test.ts` (new), `apps/api/scripts/reset-user.ts` |
| **4** | ApplyBot: read the field inventory from the rendered DOM, per ATS | Vendor resolution from URL + DOM fingerprint, posting→apply-form resolution, the generic inventory reader with **extractor-owned `controlId` handles and asserted uniqueness** (§3 layer 2), each adapter's **declared submit endpoint** (§5.4 condition 1), adapters for Greenhouse/Lever/Ashby, and the `destinationPolicy` seam with cautious defaults. | `hard` / `opus` | `apps/api/src/applybot/ats/**` (new), `apps/api/src/applybot/fields/inventory.ts`, tests against #1's fixtures |
| **5** | ApplyBot: split the retriable half into `plan` and `fill`; `prep_only` does neither-but-plan | Implements §5.1's `plan` (resolve, inventory, plan, submit-control resolution — **no user data reaches the page**) and `fill` (set values, attach resume, read back, validation sweep, install the observer). Makes `ApplyBotSubmission` the §5.5 union so `prep_only` can neither fill nor submit, and `prep_only` ships end to end on `plan` alone. | `hard` / `opus` | `apps/api/src/applybot/submission/**` (new), `apps/api/src/applybot/worker.ts`, tests |
| **6** | ApplyBot: surface the questions, collect the answers, resume the job | API routes + dashboard UI for "needs your input": the questions, the fill plan, answer collection, resume. Stores answers in the shape a later answer bank can read (§4.3), builds no matching. | `moderate` / `sonnet` | `apps/api/src/applybot/routes.ts` (new), `apps/web/src/pages/DashboardPage.tsx`, `apps/web/src/components/**`, `packages/shared` |
| **7** | ApplyBot: the enqueue route, and wire up the "Apply with ApplyBot" button | One POST route calling `enqueueApplyJob`, mapping its four outcomes to real responses; the dormant button (`ae8519d`) becomes live. Per-user queue state drives the button text. | `easy` / `sonnet` | `apps/api/src/applybot/routes.ts`, `apps/web/src/pages/DashboardPage.tsx` |
| **8** | ApplyBot: cross the submit boundary once, prove whether it submitted, and let the user resolve an unknown | `submit` as a single click plus the §5.4 three-condition evidence test and its three `needs_human` reasons; `submit_on_behalf` wiring; the crash tests from §9.3. **Plus the post-boundary resolution flow** — "it did submit" / "it did not" — which nothing else in this plan covers (§11.4). | `hard` / `opus` | `apps/api/src/applybot/submission/submit.ts`, `apps/api/src/applybot/worker.ts`, `apps/api/src/applybot/routes.ts`, `apps/web/src/pages/DashboardPage.tsx`, `apps/api/test/applybot-crash-retry.test.ts` |
| **9** | ApplyBot: the destination policy table and its user-facing disclosure | Populates §7.3's table from `e8ee08b`'s decision, plus per-domain rate limiting and the preferences-page disclosure. | `moderate` / `sonnet` | `apps/api/src/applybot/ats/policy.ts`, `apps/web/src/pages/ApplicationPreferencesPage.tsx` |

### 11.1 Parallel vs. serial, and on which files

**Can run in parallel (disjoint files):**

- **#1, #2 and #3 together.** #1 is test fixtures only. #2 is a new
  `src/applybot/fields/` directory plus shared types. #3 is a migration plus
  `src/applybot/jobs.ts`. No overlap. The only coupling is that #2's tests
  use hand-written inventory JSON rather than #1's fixtures — say so in #2's
  ticket, or the two will collide in `apps/api/test/fixtures/`.
- **#7 can be pulled forward** to run in parallel with #4 or #5, *provided*
  the default `submission_mode` is `prep_only` and #5's union type has
  landed — a live button that enqueues a job that cannot submit is safe, and
  it gives Nicole something to click early. If it is pulled forward before
  #5, the worker still has `submission: undefined`, so the job navigates and
  records, which is also safe. Per fable's binding note on the epic, this is
  the ticket that must reference `bdc2f63` and `88c8cc0` — both now merged,
  so the gate is satisfied, but the reference belongs in the ticket.
  **If #7 goes first it is the ticket that CREATES
  `apps/api/src/applybot/routes.ts`** — #6's row is the one marked "(new)"
  because #6 was ordered first; whichever of #6/#7/#8 lands first creates
  that file and the other two extend it. Say so in whichever ticket is
  filed first, or two agents will both scaffold a Fastify plugin.
- **#9** is parallel with everything once `e8ee08b` is decided; it only
  writes a table and some copy.
- **Not numbered above, and shipped after all nine: the abandon route
  (`5774682`), see §11.5.** It landed after #7 (the button that made the
  triggering state reachable) and touches `jobs.ts` (the #3-owned file)
  and `routes.ts`/`ApplyBotNeedsInputSection.tsx` (the #6/#7/#8 file), so by the rules
  stated here it had to come after all of them — which it did, by the
  calendar, without needing a rule written for it in advance.

**Must serialize, and why:**

- **#4 after #2** — #4 produces the inventory type #2 consumes. Both touch
  `src/applybot/fields/`.
- **#5 after #2, #3 and #4** — it needs the plan, the pause state and the
  inventory. It touches `worker.ts`.
- **#6 after #3 and #5** — it needs `applybot_job_questions` and something
  that actually produces questions.
- **#8 after #5** — it touches `worker.ts` and `src/applybot/submission/`,
  both of which #5 creates. **#8 and #5 must never be in flight together**;
  they are the two halves of the same boundary and a merge conflict there is
  the worst possible place for one.
- **#8 after #6, or serialize them** — #8 now carries the post-boundary
  resolution UI (§11.4), so both touch `apps/web/src/pages/DashboardPage.tsx`
  and `apps/api/src/applybot/routes.ts`. #7 touches both files too. Three
  children on one page is the collision this project has already hit; #6 →
  #7 → #8 in that order on the web file, or #7 pulled forward before #6
  starts.
- **#3 is the sole writer of `jobs.ts`** in this sequence. Anything else
  needing a `jobs.ts` change waits for it, including the three open
  follow-ups (`e48ef3d`, `12ab682`) if they touch that file.
- `packages/shared/src/index.ts` is touched by #2, #6 and #7. #2 lands
  first and defines the types; the later two add to them. Worth flagging in
  each ticket as a known shared file rather than discovering it at merge.
- **`a2830b9` has merged** (`0871798`, migration `1797400000000`), so #2's
  dependency on it is satisfied and nothing waits. Its migration number
  confirms §11.3 item 1's floor of `1797500000000` for #3. #2 still encodes
  the salary rules against `salaryAsk` / `fixedSalaryAskUsd` and against
  `targetLocation` being gone, and should **import** the preference type
  rather than restate its fields.
  `5284798` (`MAX_ANNUAL_SALARY_USD` moving into `packages/shared`) may
  still be in flight: #2 imports it and must not land a fourth copy.

**One ownership gap worth naming before dispatch: nobody owns the layer-4
Anthropic call site.** #2 is explicitly "pure functions, no browser", which
is right — the mapping rules should be testable without a network — but that
means the *call* (client, model, prompt assembly, schema, `usage` recording)
belongs to neither #2 nor #4 as written. It should go to **#2**, as a
separate injected dependency in the shape `src/integrations/anthropic/`
already establishes: #2 defines a narrow `FieldMapper` interface plus a
factory taking an `AnthropicMessagesClient`, tests pass a hand-written fake
and assert on the exact request, and the pure rule table stays pure. That is
the pattern `src/resumes/analysis.ts` and `src/matching/scoring.ts` both
follow, and `buildApp()` already defaults every AI dependency to a disabled
no-op so a test that forgets to inject one gets "feature off", never a live
call.

Whoever owns it **must record `usage` at the call site under the feature
label `applybot_field_mapping`** (§3.2), because `cc203ca`'s whole premise is
that this is nearly free at the call site and impossible to reconstruct
afterwards. That sentence belongs in the ticket's acceptance criteria, not
in this document only.

### 11.2 Why this is nine and not twelve

Things I deliberately did **not** make tickets:

- A saved-answer bank (§4.3) — record the data in #6, design the reuse when
  there is real data about repeat questions.
- Adapters for Workable / SmartRecruiters / Rippling / Recruitee — #4 ships
  three adapters plus the generic path, and the generic path *works*
  (degraded) on the rest. Adding five vendor tickets now is the fan-out the
  directive warns about; add one when a friend actually hits one.
- Cover-letter or essay generation — on the never list, and a different
  feature.
- Multi-page form support — the §6.5 scope cut. Revisit when the pause data
  shows how often it bites.
- Splitting `389767f` — the epic's own directive says split it only when
  form-filling makes a live view necessary. §7.2 makes the case that it
  *will* be necessary for `prep_only` to feel like what Nicole imagined, but
  that is her call and it is not on this critical path.

### 11.3 Child #3's binding details

Nine things, all of them cheap and all of them the kind of thing that is
expensive to retrofit. Added over two review rounds.

1. **Migration timestamp ≥ `1797500000000`.** `a2830b9` takes
   `1797400000000`.

   **Corrected 2026-12-26, when child #3 (`a7c7578`) was finally
   implemented: that floor had gone stale, and so had the replacement the
   ticket itself named.** `1797500000000` itself was taken by
   `create-seen-job-titles`, the ticket text then reserved
   `1797800000000` instead, and by the time the work was dispatched
   `1797800000000` was `create-tailored-resumes` with eight more migrations
   after it. The one that landed is **`1798700000000`**
   (`applybot-pause-resume`), allocated by the PM at dispatch against a
   newest-on-`main` of `1798600000000`.

   **So the lesson is not "the floor is now N", because any number written
   here is stale the moment the next migration lands. It is: THE TIMESTAMP
   IS ALLOCATED BY THE PM AT DISPATCH, NOT PICKED BY THE IMPLEMENTER, AND
   NOT PRE-RESERVED IN A TICKET THAT MAY SIT IN THE BACKLOG.** Two agents
   once collided on `1797500000000` because each correctly picked "later
   than the newest migration on `main`" while unable to see the other's
   branch; a number reserved in advance fails the same way, just more
   slowly, because a backlog ticket cannot see the migrations that land
   while it waits.

   **The gaps in the sequence are therefore expected and mean nothing.**
   These timestamps are allocation slots, not instants: they are spaced in
   round hundred-billions so a dispatch can hand out the next one without
   arithmetic, and a reservation that is never used (like this ticket's
   two) simply leaves a hole. Do not read a gap as a missing or reverted
   migration, and do not try to close one.

2. **Both CHECKs**, not just the requeue one — `submit_attempted_at IS NULL
   OR status <> 'queued'` *and*
   `(submit_attempted_at IS NOT NULL) = (phase IN ('submitting','submitted'))`.
   The second is what stops the column drifting from the phase by
   discipline (§5.3).
3. **The sweep's `requeue` branch should clear `submit_attempted_at`
   alongside `phase`** — defensively, not because it would otherwise break.
   *The justification in an earlier draft was wrong and is corrected here
   rather than deleted, because a correct instruction with a false reason is
   worse than no reason: the next reader trusts it.* CHECK #2 cannot reject
   that requeue — `jobs.ts:526` picks the `requeue` action only for
   `phase = ANY(PRE_SUBMIT_PHASES)`, where the column is already NULL, so
   the clear is a **no-op and a no-op cannot be rejected**. Write it anyway:
   it costs one `CASE` arm, and it keeps the statement true if the action's
   predicate is ever widened — which is precisely the class of change
   CHECK #2 exists to survive.
4. **Backfill before adding CHECK #2.** `ADD CONSTRAINT` validates existing
   rows, so any row already in `phase` `'submitting'` or `'submitted'`
   fails it with `submit_attempted_at` NULL. One statement before the
   constraint —
   `UPDATE applybot_jobs SET submit_attempted_at = coalesce(finished_at, started_at, now()) WHERE phase IN ('submitting','submitted')`
   — and the migration is correct. (No such row exists today, since no
   submission code exists; this is migration correctness, not data
   preservation, and it is the kind of thing that only bites on the one
   machine that happens to have one.)
5. **Resume must not consume an attempt** (§5.3). Test: three pause/resume
   cycles then a normal run, against `MAX_APPLY_JOB_ATTEMPTS = 3`.
6. **Prove the predicate alone holds.** Mirror
   `applybot-crash-retry.test.ts`'s trick of dropping the constraint and
   showing the claim predicate still refuses the row — the constraint and
   the predicate must each be independently load-bearing, which is the only
   way to know neither has quietly become decorative.
7. **Name the test files distinctly from #2's.** `applybot-*.test.ts` is a
   glob two children would both match; `applybot-pause-resume.test.ts` and
   `migrate-applybot-pause-resume.test.ts` are unambiguous.
8. **Scope and retention for the new PII** (§5.3): `user_id` +
   `ON DELETE CASCADE`, every read scoped to the requesting user, a stated
   retention rule, and `reset-user.ts` clearing both tables. The fill plan
   is a second copy of the user's identity data indexed by employer, which
   is the question `f47450a` closed for screenshots and this re-opens in a
   column — so it needs an answer in the ticket, not after it.
9. **A writer for §5.4's third reason string.** `recordApplyJobError`
   hardcodes `UNKNOWN_SUBMIT_REASON` as its prefix (`jobs.ts:470-476`), so
   "The employer's server answered <status>" **cannot be written by any
   existing code** — the reason string this design added has no writer.
   That is a `jobs.ts` change, and §11.1 makes #3 the sole writer of
   `jobs.ts` while #8's file list deliberately omits it, so it has to land
   here. Either parameterise the recorder (`recordApplyJobError(jobId,
   leaseId, error, boundaryReason = UNKNOWN_SUBMIT_REASON)`, keeping the
   default so no existing call site changes and keeping the phase→status
   decision in SQL where it belongs) or add a third exported constant and a
   second named recorder. The parameterised version is better: it keeps one
   function deciding the status from the phase, which is the property worth
   protecting.

### 11.4 The gap this plan had: resolving a post-boundary `needs_human`

Found by review, and it is a real hole rather than a refinement. `c71be74`
deliberately deferred the "It submitted" / "Try again" UI to "a later
ticket", #6 is **pre**-submit questions only, and the one-active-per-
application index counts `needs_human`. So an unknown-submit job **blocks
that application forever** until someone resolves it, and nothing in the
nine as first written resolved it.

Folded into **#8** rather than made #10, because it is inseparable from the
boundary's own semantics: the thing the user is being asked depends on which
of the three `needs_human` reasons produced the row, and "Try again" is the
most dangerous button in the product — it must be able to requeue only a
row the schema still permits to be queued, which after §5.3 means **never**
for a post-boundary row. The honest shape of the two choices:

- **"It submitted"** → terminal `succeeded`, application marked applied. No
  browser, no queue, no risk.
- **"It did not submit"** → **not** a requeue of that job.
  `submit_attempted_at` makes that unrepresentable and should stay that way.
  It closes the old job as `failed` with the user's own account of what
  happened, which clears the one-active index and lets the ordinary
  "Apply with ApplyBot" button enqueue a **fresh** job. The user, who can
  see their inbox and the employer's portal, is the only party with the
  evidence to make that call — which is exactly why the bot is not allowed
  to.

Both of those write a terminal status onto a `phase='submitting'` row, which
is the very thing §5.4 calls a red flag ("when a design needs a new way to
write a status, re-read the design"). The distinction is **authority, and it
has to be visible in the code, not just in this paragraph**: a new writer is
forbidden on the *worker's* path because there the bot would be inferring an
outcome it cannot know. Here the user is asserting one they can. So the
resolution is a single, explicitly named function —
`resolveApplyJobAfterSubmit(jobId, userId, outcome, note)` — which takes a
`userId` and whose predicate is `status='needs_human' AND
submit_attempted_at IS NOT NULL`, i.e. **the exact complement of the resume
path's predicate**, and which lives nowhere near `recordApplyJobError`. Two
functions, two predicates that cannot both match a row, neither reachable
from the worker loop. Both existing CHECKs are satisfied unchanged (the
phase is untouched, the status is not `'queued'`, and `error` carries the
user's note — which must be **coalesced to a non-empty default**, because
`applybot_jobs_error_explains_status` requires a non-null reason on `failed`
and the user will sometimes submit the form with the note box empty).

**Before asking, tell the user what we already know.** This is the best idea
in the whole review and it comes from a capability no competing product has:
**this app already reads the user's Gmail for status tracking**, under a
consent granted for exactly this purpose (`CLAUDE.md`'s auth section — one
Google consent covers identity and Gmail read).

A user asked "did this submit?" may genuinely not know, and **a wrong answer
is how a duplicate application happens.** Asking an uninformed question and
then acting on the answer is the weakest link in this whole design — weaker
than any of the machine verdicts, because at least those fail closed. So
before the question is put:

1. **Search the user's mail for a confirmation** from the ATS domain or the
   employer's domain, received since `submit_attempted_at`. "We received
   your application" from `no-reply@greenhouse.io` timestamped four minutes
   after the attempt is near-conclusive, and it is evidence the user can
   check themselves rather than a verdict we are asking them to trust.
2. **Show the observer's recorded request list** (§5.4's calibration
   record): method, URL and status, no bodies. "ApplyBot saw one POST to
   `jobs.lever.co/...` that returned 504" is a sentence a person can reason
   about.
3. **Then ask**, with those two things on screen, and keep "I don't know"
   available as an answer that leaves the job exactly where it is. An
   unresolved job blocking one application is a much smaller harm than a
   guessed resolution producing a second one.

Properties worth having: it uses a permission the user has already given for
this exact purpose, so it adds no consent step; it degrades safely (no
matching mail → the question is asked as before, never "no mail therefore
not submitted" — **absence of a confirmation email is not evidence of
non-submission**, the same one-directional rule as §5.4's confirmation
assertion); and it reuses the existing Gmail integration rather than adding
a surface.

**Open, and flagged in §10.2:** whether the fresh job created after "it did
not submit" should default to **plan-only**. Recommendation is yes — the one
thing known about that destination is that a submission attempt produced an
unreadable outcome, so a second automated attempt down the same path is the
least informed option available. Child #8 must make that a one-line policy
choice, not a branch through the resolver.


If #8 looks too big at dispatch time, **this is the clean seam to split
on** — the API + UI half separates from the worker half without either
losing its argument.

### 11.5 The gap this plan had: no way out of a structural pause — shipped as `5774682`

*Added 2026-12-29 (ticket `9ceb281`), found by the `opus` review of
`17f5e3d`. Until now the abandon route existed in exactly one sentence of
this document (§6.8) and nowhere in §11 — a reader working through this
section to see what is built, excluded, or still open would not find it at
all.*

**Same shape as §11.4, pre-submit side.** §11.4 exists because a
post-submit-boundary `needs_human` row had no terminal exit the user could
reach. A **structural** pre-submit pause (§6.8) has the identical problem
one boundary earlier: resuming it is not refused — §5.3's resumability is a
fact about the row, not about whether resuming helps — so the user can
press Resume forever and never make progress (see §9.3's new test for the
duplicate-append behaviour this produces). Unlike §11.4's gap, this one was
not folded into an existing child; it shipped as its own ticket, `5774682`,
after child #7 (`b3235ef`) put the triggering button in front of a real
user.

**What shipped, read from the merged code rather than assumed:**

- A sixth `applybot_jobs.status` value, `cancelled` (migration
  `1799200000000`), terminal and carrying `finished_at` like
  `succeeded`/`failed`/`needs_human` do — but, deliberately, **not**
  required to carry an `error` the way those two are:
  `applybot_jobs_error_explains_status` was not extended to `cancelled`,
  because there is nothing to explain about a user choosing to stop.
  `abandonApplyJob` still writes one anyway, for the audit trail
  (`ABANDONED_REASON`, a fixed sentence), but the schema does not demand
  it.
- `cancelled` was deliberately **not** a reuse of `failed`: `failed` is a
  *worker's* verdict (`recordApplyJobError`, the recovery sweep's give-up
  branch), and conflating "the bot gave up" with "the user walked away"
  would make every `failed` row ambiguous to anyone reading the column
  later. `succeeded` was simply false.
- `abandonApplyJob(userId, jobId)` (`apps/api/src/applybot/jobs.ts`), with
  **no lease required of the caller** — the whole point, since the user
  does not have one. Its predicate is exactly §5.3's resumability shape,
  user-scoped: `status = 'needs_human' AND phase = ANY(PRE_SUBMIT_PHASES)
  AND submit_attempted_at IS NULL AND user_id = $2`. That is also exactly
  the acceptance criterion this ticket's review checked for: `running`
  fails the `status` clause, and every post-submit-boundary `needs_human`
  row fails both the `phase` clause and the `submit_attempted_at` clause —
  so the route **structurally cannot reach a post-boundary row**, the
  §11.4 case stays §11.4's alone, and the two resolution paths can never
  both match the same row.
- It never writes `submit_attempted_at` (same reasoning as `resumeApplyJob`
  — a statement that does not mention the column cannot clear it, and the
  column is write-once besides, per the write-once trigger §5.3 added).
- Because `cancelled` is not in `ACTIVE_STATUSES`
  (`['queued','running','needs_human']`), a cancelled row drops out of
  `applybot_jobs_one_active_per_application` the instant the transaction
  commits, and the application becomes enqueueable again immediately — no
  separate "clear the lock" step exists or is needed.
- `applybot_job_questions` and `applybot_job_plans` are untouched by
  abandon — same posture as every other terminal transition: the record of
  what ApplyBot asked and decided stays exactly as it is.
- The route: `POST /applybot/jobs/:jobId/abandon`
  (`apps/api/src/applybot/routes.ts`), 404 (not 403) for both "not yours"
  and "not in an abandonable state" — the same not-found posture every
  route in this file already takes, so the response cannot be used to
  probe whether a job id exists. The dashboard exposes it as an "End this
  application" button next to Save answers / Resume on a `needs_human`
  card (`apps/web/src/components/dashboard/ApplyBotNeedsInputSection.tsx`).

**What did not ship, and is not claimed here:** the button above renders on
every `needs_human` card the component shows, not only on a structural one
— the UI does not currently distinguish "abandon is the only real exit"
(structural) from "answering would also work" (field). That is a product
question for whoever owns the needs-input UI next, not something this
ticket's scope (documentation only) decides; this document should not
assert a kind-based gate that the code does not have.

---

## 12. Things in the ticket I think are wrong

Reported rather than designed around, per the PM's standing preference for
re-scoping over building on a bad premise.

1. **"Four modes are being introduced (a2830b9, c23e757)."** No. `a2830b9`
   makes the *salary ask* four-way (`range_bottom` / `range_midpoint` /
   `range_top` / `fixed_amount`, nullable); `c23e757` only moved a section
   and explicitly changed no field or option. `submission_mode` remains
   `prep_only | submit_on_behalf`. The dispatch briefing repeats the
   conflation. Designed against the real shapes (§4.1 and §4.4 for the ask,
   §7 for the two modes); recommendation is to keep submission mode at two.
   **Confirmed mid-task** by the coordinator's own follow-up, which supplied
   the implemented field names — so this is now a settled correction rather
   than my reading of two tickets.
2. **"The same vendors host the application forms."** *Adjudicated:
   imprecise rather than wrong.* True of the form; imprecise about the URL
   we stored, which varies by board — the apply form itself, a different
   Greenhouse host, or (Databricks only, of the two examples I first gave)
   the employer's own careers page. §2.2 item 5 has the corrected version.
   Either way posting→apply-form resolution is a real step that can change
   host, which is why §3's layer 1 exists and why §5.4 pins the submit
   endpoint's origin to the **ATS**, not the page.
3. ~~**"An LLM reading the DOM" as an option."**~~ *Withdrawn. The review
   ruled against me and I think correctly.* The ticket asked for options
   argued with their failure modes, and listing the dangerous one with its
   failure mode is what that means — my own layer 4 is still an LLM reading
   a projection of the DOM, so the objection was to a framing, not to an
   option. The §3 analysis of why raw HTML is the wrong input stands on its
   own; the claim that the ticket "nudged toward danger" does not, and is
   removed.
4. **Q4 assumes a pause state that does not exist.** `needs_human` today
   means two things — "I may have submitted and I don't know" and "it did
   submit but I couldn't record it" — both post-boundary, both deliberately
   terminal and un-re-enqueueable. (An earlier draft of this item said "one
   thing"; corrected.) A pre-submit pause is a third and is the opposite in
   every way: safe, resumable, and the common case. That is a schema change
   (§5.3), not a code change, and it also turns a single reviewed
   code-guarded requeue path into three, which is the argument for moving
   the guarantee into a constraint. **And nothing resolves a post-boundary
   `needs_human` today, which means an unknown submit blocks that
   application forever** (§11.4). Those are the two most consequential
   things in the ticket that were not visible from the ticket.
5. **The preference model is narrower than real forms.**
   `voluntary_disclosures` has five columns; measured forms ask about
   sexual orientation, transgender identity, age band, neurodivergence,
   parent and refugee status. The safe default (leave blank) covers it, but
   "ApplyBot can answer the voluntary disclosures" is not quite true and
   Nicole should know before she says it to a friend.
6. **The epic's own stale lines.** `CLAUDE.md` has been corrected about
   RabbitMQ, but the epic body still describes RabbitMQ provisioning and
   screenshot-polling as the plan; both are superseded by its own later
   comments. Worth an edit so the next reader does not design against the
   top of the ticket.

---

## 13. Review record

`fable` reviewed this document twice on 2026-12-10, returning **MERGE WITH
FIXES** both times. Recorded here because nine children inherit the result
and the next reader should know which parts have been attacked and survived.
Round one is below; round two is §13.1.

**Three fixes applied, each of which changed the design rather than the
prose:**

1. **§5.4's "one safe negative" is gone.** It classified a 4xx/5xx as
   "received and rejected → `failed`", and `failed` is excluded from
   `ACTIVE_STATUSES` and from the one-active-per-application index — so the
   next button click would have submitted again. Cloudflare returning a
   502/504/524 over a stored application makes that a real path, not a
   theoretical one. At or after the boundary there are now exactly two
   verdicts.
2. **§5.4's positive verdict needed three conditions, not one.** "Exactly
   one 2xx" is satisfiable by telemetry. It now requires a match against
   the adapter's declared submit endpoint *and origin*, a 2xx-or-matched-3xx
   (Lever's real success shape), and the form being gone or a confirmation
   shown. The asymmetry argument was also backwards: a false positive is a
   silently lost application, not an unnecessary question.
3. **§5.0's `plan` / `fill` split.** `prep_only` as specified filled the
   form and discarded it — pure PII exposure with no deliverable, and the
   deliverable (the plan) existed five steps earlier. The retriable half is
   now two steps with a union type between them, which also made §9.4's
   inspect script read-only by construction instead of by care.

**Also folded in:** `minAnnualSalaryUsd` became Ask-only (§4.1); boolean
polarity is named as the one exception to "never a value" and bounded by
agreement (§3, §3.1); `controlId` is the extractor's handle, never the
page's `id` (§3 layer 2); "agreement, not precedence" was undefined and is
now layer 4 over the **whole** inventory at twice the cost (§3.1, §3.2);
the resume-exfiltration threat is named (§3); seven never-answer-list gaps
closed (§1 items 2, 3, 5, 6, 7); and §11.3/§11.4 carry child #3's binding
details and the post-boundary-resolution gap.

**Verified clean by the review, no action needed** — worth recording so
nobody re-litigates it:

- `unsafeAllowedAddresses` is reachable only via `EgressPolicyOptions` ←
  `BrowserJobOptions.egress` ← `ApplyBotWorkerOptions.egress`, and
  `scripts/applybot-worker.ts` passes no `egress`. **Production has no path
  to it and this design adds none.**
- Ashby's client-rendering generalises across `/Ashby`, `/notion` and
  `/ramp`, so "rendering is mandatory" (§2.2) is not one board's quirk.
- Greenhouse's 34 inputs with zero `name` attributes, the `#question_<id>`
  pattern, 13 `aria-required` controls and the Turnstile markup all
  re-verified independently.
- Every figure in §3.2 recomputes exactly, and nothing in the table depends
  on the unverified Haiku 5.5 pricing line.
- The `submit_attempted_at` CHECK was attacked and no wedge was found.

**Of my six objections to the ticket (§12):** two upheld (the four-way
conflation; the missing pause state — called the best catch in the
document), one corrected to "imprecise rather than wrong", one upheld and
scheduled (the stale epic body), one withdrawn (the "nudged toward danger"
framing), and the preference-model-narrower-than-reality point stands as a
thing for Nicole rather than a defect.

### 13.1 Second review round (same day)

Re-review confirmed all three must-fix items from §13 as fixed — the
duplicate-application path verified gone by grepping every spelling of a
negative verdict — and raised one new finding of the same kind in the
opposite direction, plus prose.

**The new lead finding: an unsubmitted application could still be recorded
as submitted.** §5.4's condition 3 accepted "the form is gone" on its own,
and condition 2 accepted any 3xx on the matched endpoint regardless of where
it landed. So a failed submit that returns a matched 2xx with an error body
and re-renders as an error screen, or whose POST 302s to an error page,
satisfied all three conditions → `succeeded` → a silently lost application.
Fixed: a 3xx counts only if its `Location` matches the adapter's declared
**confirmation** URL, and form-gone now requires the adapter's confirmation
assertion or form-gone **plus** no error/retry vocabulary rendered.

**The adapter-calibration problem**, which was the finding I'd think
longest about: condition 1 needs a declared submit matcher, and Greenhouse's
and Ashby's cannot be learned without a real submission — the fixtures are
sanitised of scripts and the design forbids live submits. A wrong matcher
would have failed condition 1 on every real run, so every application would
end `needs_human`: safe, unusable, and discoverable only in production.
Fixed by the reviewer's own proposal, now §5.4: the observer records every
non-GET request it saw (method, URL, status — never bodies) into the
`needs_human` record, so the first real run per vendor calibrates that
vendor's adapter. Condition 1 also became a **request matcher** rather than
URL+origin, because a shared GraphQL endpoint can never be unique by URL.

**Also fixed:** §6.3's stale "`prepare_only` means ApplyBot fills and the
user submits", plus the declined-vs-absent distinction the §5.5 argument was
silently over-claiming (the destination-policy downgrade is code-guarded,
not structural, because the policy is only knowable after the browser
opens); §5.4's new reason string had **no writer**, since
`recordApplyJobError` hardcodes `UNKNOWN_SUBMIT_REASON`, which makes it
#3's ninth binding detail; §11.3 item 3's justification was **false** (the
sweep's clear is a no-op and a no-op cannot be rejected) and is corrected
with the defensive write kept; a missing migration backfill before CHECK #2;
three never-answer-list clauses that promised more than the rules encoded
(bundled consents, the retention of decisions, and required-vs-optional);
and the Gmail-evidence design in §11.4, which was the best product thought
in either review round.

**The real hole in the agreement argument, found and closed.** The two
layers are **not** independent on boolean polarity, because both read the
same label — so a `display:none` word or a divergent `aria-label` flips both
readers while the human sees the direct question. Agreement contained
nothing there, which is exactly where never-list item 8 promised *never*.
Closed by §3.1's rule 1 (visible text only, with a materially divergent
accessible name counting as a **disagreement → Ask**), binding on child #4,
and by Nicole's decision to Ask on `negated` for the work-authorisation set.

**Lever re-verified live**, vindicating the 3xx allowance and adding a trap
worth having: `<form id="application-form" method="POST"
enctype="multipart/form-data">` with no `action`, and the visible
`#btn-submit` is `type="button"` while the real `#hcaptchaSubmitBtn` is
`type="submit"`, `class="hidden"` and hCaptcha-wired. The submit control on
one of our three vendors is one a human would never click.

**Confirmed clean in round two, don't revisit:** the plan/fill split walked
step by step with nothing typing or dispatching on the `plan` path; `plan`
sends preference keys and questions but never values; §9.4 read-only by
construction; §11.4's predicate complementarity holds *because of* CHECK #2
(within `needs_human`, `submit_attempted_at IS NULL` ⇔ a pre-submit phase,
so the two predicates partition the set with no row matching both or
neither); every cost figure recomputed, including "twice" at 2.05×; all
§11.3 details present; migration-timestamp floor, filenames and
serialization order still correct.
