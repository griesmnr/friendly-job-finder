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
- [1. What the bot will NEVER answer automatically](#1-what-the-bot-will-never-answer-automatically) — the list for Nicole
- [2. Measured evidence](#2-measured-evidence) — real forms, read 2026-12-10
- [3. Q1: how fields are identified](#3-q1-how-fields-are-identified)
- [4. Q2: preferences → form fields](#4-q2-preferences--form-fields) — incl. §4.4, the salary case worked through
- [5. Q3: the submit boundary](#5-q3-the-submit-boundary)
- [6. Q4: pause-and-surface, concretely](#6-q4-pause-and-surface-concretely)
- [7. Q5: submission mode](#7-q5-submission-mode)
- [8. Q6: resume attachment](#8-q6-resume-attachment)
- [9. Testing without submitting real applications](#9-testing-without-submitting-real-applications)
- [10. Dependencies on Nicole's decisions](#10-dependencies-on-nicoles-decisions)
- [11. The child-ticket plan](#11-the-child-ticket-plan)
- [12. Things in the ticket I think are wrong](#12-things-in-the-ticket-i-think-are-wrong)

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
friend. It is the product's safety story. It needs her approval before any
child ticket is dispatched.*

ApplyBot fills in the answers you already gave it, and nothing else. There
is a short list of things it will never answer on its own — not "usually
not", not "unless it's confident". Never. If a form asks one of these,
ApplyBot stops, leaves the application unsent, and asks you.

**ApplyBot will never:**

1. **Write anything in your voice.** It will not write a cover letter, an
   essay, a "why do you want to work here", or any other question that
   wants you to say something in your own words. Those are you, not a bot.
2. **Agree to anything on your behalf.** It will not tick a box that says
   you've read a privacy notice, that you agree to terms, that you certify
   your answers are true and complete, or that you consent to a background
   check or a credit check — unless you already told ApplyBot yes to that
   exact question, in your preferences.
3. **Answer a question you haven't answered.** If a form asks something
   that isn't in your ApplyBot preferences, it does not guess, and it does
   not reason from something nearby. It asks you.
4. **Answer the voluntary diversity questions you left blank.** Race,
   gender, pronouns, veteran status, disability status, sexual
   orientation, age, anything like them: if you filled it in, it uses your
   answer. If you left it blank, it leaves it blank. It never picks
   "prefer not to say" for you either — leaving it blank and declining are
   different answers, and that choice is yours.
5. **Name a salary number you didn't set.** It only ever asks for the
   amount your own settings tell it to ask for. If you haven't yet chosen
   what to ask for, it does not pick something sensible-looking on your
   behalf. And if the job posting doesn't show a pay range for it to work
   from, it does not invent one. Either way it asks you first. Not
   choosing is never read as "anything is fine".
6. **Change your eligibility answers to suit the job.** It will never say
   you're authorised to work somewhere, or that you don't need
   sponsorship, or that you have a clearance or a licence, unless that's
   what you told it.
7. **Claim experience you don't have.** It will not invent years of
   experience, a degree, a certification, or a skill rating you didn't
   enter.
8. **Opt you in to anything.** Newsletters, job alerts, texts, WhatsApp,
   marketing: off unless you turned them on.
9. **Get past a "prove you're human" check.** If a form has one, ApplyBot
   does not try to solve it and does not pay anyone to solve it. It stops.
10. **Log in as you anywhere.** If an application needs an account on the
    employer's or the job site's own system, ApplyBot stops. It never
    types a password.
11. **Pay anything, or enter payment details.** No card numbers, ever, for
    any reason.
12. **Send a second application to the same job.** If it ever isn't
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
created. Throwaway scripts; deleted. The numbers below are what the rest of
this document argues from, because every option in Q1 sounds plausible in
the abstract and only one of them survives contact with these pages.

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
- Submit control: `<button type="submit">Submit application</button>`.
  The surrounding `<form method="get">` posts via `fetch`, so **submission
  is not a form navigation** and cannot be detected as one.
- Bot checks present in the page: an invisible reCAPTCHA key and a
  `<div class="application--turnstile">` container with a Turnstile site
  key (`use_cloudflare_turnstile: false` for this board, but the machinery
  is shipped and per-board).

**Lever** (`jobs.lever.co/outreach/<id>/apply`), server-rendered:

- Stable `name` attributes **and** `data-qa` hooks: `name`, `email`,
  `phone`, `location`, `org`, `urls[LinkedIn]`, `urls[GitHub]`,
  `urls[Twitter]`, `urls[Portfolio]`, and `input[type=file][name=resume]`
  (`data-qa="input-resume"`).
- EEO is three plain `<select>`s: `eeo[gender]`, `eeo[race]`, `eeo[veteran]`.
- Pronouns are a checkbox group **plus** a free-text custom field.
- `h-captcha-response` hidden input, with hCaptcha wired into the submit
  button's own handler (`hcaptchaSubmitBtn`, `hcaptchaTokenExpired`).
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
5. **The stored `job_url` is not reliably the apply form.** Greenhouse's
   `absolute_url` is sometimes the *employer's own* site with `?gh_jid=`
   (measured: `databricks.com/company/careers/...?gh_jid=`,
   `boards.greenhouse.io/figma/...?gh_jid=`), which embeds the board.
   Resolving posting → apply form is a real step that can cross origins,
   and the ticket's "the same vendors host the application forms" is true
   of the form but not of the URL we stored.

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
  knowing it is `requiresSponsorship` inverted.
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
allowed to produce a value**, and the answer is *none of them*.

> **The rule that makes this safe: the identification layer chooses a
> preference key, never a value. Values come only from the database.**

Concretely, the pipeline is four layers, and each one may only *narrow*:

1. **Vendor resolution** (adapter, from the URL + a per-vendor DOM
   fingerprint). Produces: which ATS, where the apply form is, and the
   vendor's destination policy (§7.3). Resolving posting → apply form may
   cross origins and is subject to the existing egress filter unchanged.
2. **Inventory extraction** (adapter-assisted, generic fallback). Produces
   a flat, text-only list of controls from the **rendered** DOM: tag, input
   type, id, name, `autocomplete`, requiredness, the label text, the option
   list for selects/radios/comboboxes, `accept` for file inputs,
   `maxlength`. Nothing else. No HTML, no scripts, no page prose.
   Measured size: **~500–650 tokens** for a real form (Greenhouse 511,
   Ashby 640) versus 21k–184k for the raw page.
3. **Structural mapping** (adapter rules, then generic heuristics). Claims
   a control only when the vendor rule *and* a semantic check on the label
   both agree. This is an **allowlist**: a control it does not claim stays
   unclaimed. Measured coverage: the 8 core identity fields plus the file
   input plus the EEO controls on Lever, on all three forms, for free.
4. **Semantic mapping of the residue** (one LLM call, only if anything is
   left). Input: the distilled inventory of **unclaimed** controls plus a
   rendered list of the user's available preference keys and their
   human-readable questions. Output: constrained by a JSON schema to
   `{controlId, action: "fill" | "ask" | "skip", preferenceKey?}` —
   `preferenceKey` must be one of the keys we sent, validated after the
   call. **No free text is ever accepted from the model and put in a
   form.**

Layer 4's output is then re-checked against the never-answer rules (§1,
encoded in code at §6's detection table) before it can become a fill. A
model that says "fill the privacy-notice acknowledgement from
`backgroundCheckConsent`" is rejected by the rule table, not trusted.

**Why this beats (b) on the injection risk specifically**, which is the
reason to do it this way rather than the cost: the worst thing a hostile
page can achieve is (i) an unnecessary pause, or (ii) the wrong *stored*
value in the wrong *stored* field. It cannot cause arbitrary text to be
typed into an employer's form, because there is no code path from model
output to a form value. That is a structural property, not a prompting
one — the same discipline as the submit boundary being a claim predicate
rather than an `if`.

### 3.1 The hybrid's failure mode

The PM asked for this explicitly, and it is not "the LLM hallucinates".

**Primary failure mode: layer 3 claims a field it should have left for
layer 4 or for the user.** A hybrid has a boundary, and the boundary is
where it fails. If the adapter rule for Greenhouse says "`#phone` is the
phone number", and Greenhouse later uses `#phone` for an emergency contact,
layer 4 never sees that control, the user is never asked, and a phone
number goes in the wrong box. The heuristic layer is *more* dangerous than
the LLM layer precisely because it is confident and silent.

Three mitigations, all cheap, all required of child #2 and #4:

- **Agreement, not precedence.** An adapter rule may claim a control only
  if a semantic check on the label *also* passes. `#phone` labelled
  "Emergency contact phone" is not claimed by the phone rule; it falls
  through to layer 4 and then to the user.
- **Read-back verification.** After filling, every value is read back from
  the element it was written to and compared to the plan. A mismatch is a
  hard stop before the boundary. This also catches typeahead comboboxes
  that silently discarded the typed text.
- **Fixtures as a drift alarm.** Each adapter is pinned to a captured
  fixture of that vendor's real form (§9). A manually-run re-capture script
  diffs live against committed; a diff is a ticket. This is the only
  honest answer to "how do we find out Greenhouse redesigned" — we look,
  on purpose, rather than hoping.

**Secondary failure mode: the residue is the whole form.** On a vendor with
no adapter, layers 1–3 contribute almost nothing and the design degenerates
to (b)-with-a-distilled-inventory. That is acceptable (the inventory is
still ~600 tokens, not 184k) but it means per-vendor coverage is the thing
that makes ApplyBot good, and there is no shortcut to writing it.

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
| **Chosen: LLM on the residue only** | 1,500 cache-write + 250 | 400 | **$0.0083** |
| Chosen, when layers 1–3 claim everything | — | — | **$0.00** |
| (a) heuristics only / (c) adapters only | — | — | **$0.00** |

Per-month, at the scale Nicole described (friends testing; say 3 users ×
20 applications/month = 60 applications):

- chosen hybrid: **~$0.50/month**, and less as adapter coverage grows
- whole-inventory LLM: ~$1.00/month
- raw DOM: ~$10/month (and ~$23 if they all happen to be Lever)

**Honest conclusion on cost: it does not decide this.** Ten dollars a month
is not a real constraint for this app, and any answer that said "we chose
the cheap one" would be dressing up the real reason. The decision is made
on injection surface first and silent-failure modes second; the 20×
cost difference is a tiebreaker and a nice property to have when
`cc203ca` starts attributing spend per feature.

What `cc203ca` needs from this design: form mapping should be labelled as
its **own** feature (`applybot_field_mapping`), separate from scoring and
resume analysis, and the call must record `usage` at the call site like
every other. Because the residue call is conditional, the useful metric is
**cost per application** and **share of applications that needed a call at
all** — that second number is the one that tells Nicole whether adapter
coverage is paying off.

If cost ever does matter, the lever is the model, not the design: a
Haiku-tier model on a classification-shaped task with a schema-constrained
output would roughly halve it at the published Haiku 4.5 rates ($1/$5).
Note `CLAUDE.md` records a Haiku 4.5 → 5.5 move on 2026-12-09 that "cut
input price 10x while the newer tokenizer raised token counts ~30%" —
**re-derive that from the live pricing page before putting it in any
arithmetic**; I have not verified it and this document does not rely on it.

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
| `requiresSponsorship` | "Will you require visa sponsorship now or in the future?" | **Auto**, including the inverted phrasings ("Do you have the right to work without sponsorship?"), because the stored field is phrased positively and the inversion is mechanical. |
| `usCitizen` | "Are you a US citizen?" | **Auto.** |
| `canStartImmediately` | "Can you start immediately?" / "Notice period" | **Auto** for the yes/no. **Ask** for a date or a notice period in weeks — we store a boolean, not a date. |
| `willingToRelocate` | "Willing to relocate?" | **Auto.** |
| `officeDaysOk` | "Able to work from the office N days/week?" | **Auto** for yes/no. **Ask** when it asks for a specific number of days. |
| `maxTravelPercent` | "Able to travel up to X%?" | **Auto** when the form's X ≤ stored max → yes; when X > stored max → **no**, which is also an Auto answer, and is the honest one. **Ask** when it asks the user to state a percentage and the control is an enum whose buckets straddle the stored value. |
| `salaryAsk` (`range_bottom` \| `range_midpoint` \| `range_top` \| `fixed_amount` \| **NULL**) + `fixedSalaryAskUsd` | "Salary expectation", "Desired compensation", "Expected rate" | **Auto** when `salaryAsk = 'fixed_amount'` (use `fixedSalaryAskUsd`, which the DB's biconditional CHECK guarantees is present), or when `salaryAsk` is range-relative **and a range was actually parsed from this posting**. **Ask** in every other case — see §4.4, which works the NULL case through in full. |
| `minAnnualSalaryUsd` | "Minimum acceptable salary", "What is the lowest you would accept" | **Auto.** A walk-away **floor**, *not* the ask — never reuse it as the ask, and never use the ask as the floor (a2830b9 is explicit: a user can sensibly have a floor of 100k and ask for 140k). Independently, a floor of NULL is **never** read as 0. |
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
   reviewed plan the user completes themselves, and "ApplyBot filled
   everything except the pay box, which it left for you, and here's why" is
   a good outcome. In the plan: `prep_only` finishes `succeeded` with its
   `ask` entries rendered as *"left for you"*; `submit_on_behalf` turns any
   `ask` entry into a pause. One rule, two renderings — and that is the
   general shape of the mode difference (§7.2), not a salary special case.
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
`phase='submitting'` and *awaits the commit* before calling `submit`. This
section says what goes in each half, finds a hole that pause-and-resume
opens in the existing guarantee, and designs the submission test.

### 5.1 What goes in `prepare`

Everything the employer never sees. All of it is replayable from a blank
browser context, because that is what a retry is.

1. Resolve posting → apply form (may cross origins; egress filter
   unchanged). Identify the vendor.
2. Consult the destination policy (§7.3). `never` → stop here, not a
   submission question.
3. Extract the field inventory from the rendered DOM.
4. Build the **fill plan**: every control → `fill(preferenceKey, value)` |
   `ask(question)` | `skip(question)`. Run the never-answer rule table over
   it. Choose the resume (§8).
5. If the plan contains any `ask`, **pause** (§6.6). Do not fill, do not
   cross anything.
6. Fill: set values, set the resume file from `resumes.file_bytes` as an
   in-memory Buffer via `setInputFiles` (no disk write, consistent with
   `f8c096b`).
7. **Read back** every filled value from the element it was written to and
   compare to the plan. Any mismatch → stop, pre-submit, with the plan and
   the mismatch recorded.
8. Locate the submit control and resolve it **uniquely**. If it cannot be
   uniquely resolved, or if the only forward control is a Next/Continue
   (§6.5), pause. **This is where the single-click guarantee is
   established** — `submit` does not search for a button.
9. Pre-submit validation sweep: no control the form marks required is still
   empty; no validation error is rendered. A failure here is pre-submit and
   retriable/askable, which is the whole reason to do it before the
   boundary rather than discover it after.
10. Install the submission observer (§5.4) — the response listener must
    already be attached before the click, and attaching it is not an
    irreversible act, so it belongs here.

### 5.2 What goes in `submit`

Exactly one irreversible action and then observation. Nothing else:

```
click(the control resolved in prepare step 8)
await the observer's verdict, bounded by a timeout
```

Explicitly forbidden inside `submit`: locating a control, filling a field,
a second click, a retry, a reload, any navigation we initiate, any
"if that didn't work, try…". Every one of those is a second application
risk. If `submit` needs any of them, the design is wrong and the work
belongs in `prepare`.

### 5.3 The hole that pause-and-resume opens, and how to close it

Today the structural guarantee is the CHECK
`status <> 'queued' OR phase = 'queued'` plus the claim predicate's
`phase = ANY(PRE_SUBMIT_PHASES)`. Together they make "a claimable row past
the boundary" unrepresentable — **as long as nothing legitimately writes
`status='queued', phase='queued'` onto an existing row.**

Pause-and-resume needs exactly that write: the user answers the question and
the job goes back on the queue. The moment that code path exists, a bug in
it (or a well-meant "retry this job" operator script) can resurrect a row
that already crossed the boundary, because resetting `phase` to `'queued'`
satisfies the CHECK. The guarantee degrades from *unrepresentable* to
*guarded by the correctness of the resume path*.

**Close it the same way `c71be74` closed the first one — in the schema:**

```sql
ALTER TABLE applybot_jobs ADD COLUMN submit_attempted_at timestamptz;
-- written in the same UPDATE as phase='submitting'
ALTER TABLE applybot_jobs ADD CONSTRAINT applybot_jobs_submitted_never_requeued
  CHECK (submit_attempted_at IS NULL OR status <> 'queued');
```

A row that has ever attempted a submit can then never be `queued` again, by
any code, whatever it does to `phase`. The claim predicate's existing phase
filter stays as the belt to this braces, exactly as the current CHECK is the
backstop to the predicate. `beginApplyJobSubmit` becomes the only writer of
`submit_attempted_at`, set in the same statement as the phase step, so the
column cannot drift from the phase.

Two more things the resume path needs, both structural:

- **A pre-submit pause must be distinguishable from an unknown submit, and
  the distinction must not be a string.** Reuse what already exists:
  `needs_human` **with a pre-submit `phase`** means "paused, waiting for an
  answer, safe to resume"; `needs_human` with a boundary phase means "never
  resume". `isPastSubmitBoundary` already answers this and already fails
  closed. The resume operation's predicate is therefore
  `WHERE status='needs_human' AND phase = ANY(PRE_SUBMIT_PHASES) AND submit_attempted_at IS NULL`.
- **Resume must not be an enqueue.** `ACTIVE_STATUSES` includes
  `needs_human`, so `enqueueApplyJob` already refuses to create a second
  job for an application that is waiting on a human, and that must not
  change — it is the thing stopping the user from double-applying by
  clicking the button again. Resume updates the *existing* row, preserving
  the one-active-per-application index.

### 5.4 The test for "has this actually submitted?"

The requirement is asymmetric: a false "not submitted" means a second real
application; a false "submitted" means an unnecessary question. So the test
must be conservative toward "assume submitted".

**The design decision that makes this tractable: there is no verdict
"definitely not submitted" in the state space at or after the boundary.**
The existing schema already refuses to express it — `recordApplyJobError`
maps anything at/past the boundary to `needs_human`, and the recovery
sweep's `ELSE` branch is `unknown-submit`, not `submitted`, on purpose. We
do not need a reliable "did it submit" test. We need a reliable "**did it
definitely submit**" test, and everything that is not a definite yes is
`needs_human`. That removes the dangerous failure from the design rather
than trying to be accurate enough to avoid it.

Evidence, strongest first:

1. **The submit request's response status.** Before the click, attach a
   `page.on("response")` listener recording every **non-GET** request to
   the ATS's own origin. After the click:
   - exactly one such request, **2xx** → *definitely submitted*. Phase
     `submitted`, then `succeeded`.
   - exactly one such request, **4xx/5xx**, *and* the apply form is still
     rendered with no confirmation → the server received and rejected it.
     This is the only safe negative, and it is safe because in a
     single-click design there was no earlier submit for a 4xx to be a
     duplicate-detection response to. Pre-submit-style `failed`, with the
     response body recorded; **not** auto-retried (`failed` is terminal
     today and should stay terminal here).
   - anything else — zero requests observed, more than one, a request that
     never completed, the listener fired after the timeout → **unknown** →
     `needs_human` with `UNKNOWN_SUBMIT_REASON`.
2. **A vendor confirmation assertion** (adapter-provided: a confirmation
   URL, or a known "Thanks for applying" DOM assertion). Corroboration
   only, and strictly one-directional: its presence upgrades confidence,
   its **absence is never evidence of non-submission**. A vendor changing
   its confirmation copy must not be able to produce a duplicate
   application.
3. **Timeout.** Always unknown. Never a negative.

Why the network observation and not a DOM assertion as the primary: measured
on Greenhouse, the submit control is a `type="submit"` inside a
`method="get"` form that posts via `fetch` — there is no navigation to
observe, and the post-submit DOM is a client-rendered state change that a
redesign can alter at will. The HTTP response is the thing the employer's
server actually produced.

Two ordering rules that are as load-bearing as the boundary commit itself,
and belong in the same comment block in `worker.ts`:

- The listener is attached in `prepare`. Attaching it after the click loses
  the response; attaching it inside `submit` before the click is also
  correct but puts avoidable code on the irreversible side.
- The click is the **last** statement that can cause an outbound request.
  Anything after it only reads.

### 5.5 `prep_only` must not be able to reach the boundary

The cleanest expression of `submission_mode = 'prep_only'` is not "call
`submit` but make it a no-op". It is: **the worker is never handed a
`submit` function at all.** `ApplyBotSubmission` becomes a union —
`{ prepare }` or `{ prepare, submit }` — and `fillAndSubmit` only calls
`beginApplyJobSubmit` on the second shape. A prep-only job then cannot
cross the boundary because there is nothing to call, in the same spirit as
`stepPhase` being private so that `'submitting'` is reachable only through
`beginApplyJobSubmit`.

---

## 6. Q4: pause-and-surface, concretely

A pause is only as good as its detection; an undetectable uncertainty is an
unsafe one. Each row below is a rule child #2/#4 must implement, with the
signal it reads. Everything here happens in `prepare`, strictly before the
boundary.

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
  destination with an invisible bot check, i.e. ApplyBot fills and the user
  submits. That default is the one that cannot harm a real person's job
  hunt, and it is reversible by a table entry once she decides.
- Never solve, never pay a service, never retry a challenged submit.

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
| **Required legal attestation** | required control whose label matches an attestation vocabulary: *acknowledge, I certify, I agree, I confirm, consent, terms, privacy notice, accurate and complete* | Measured on Vercel's Greenhouse form: two of them, both required. **Consequence: fully autonomous submission on that posting is impossible under the never-answer list.** Nicole needs to know this is a *common* shape, not a rarity. |
| **Required free-text essay** | required `textarea`; or a text input with `maxlength` > 200; or a label that is a question longer than ~120 characters | Measured on Ashby: two required essays. Writing them is in the never list (no cover-letter/essay generation in scope). |
| **Pay expectation ApplyBot cannot derive** | compensation vocabulary in the label, and either `salaryAsk IS NULL` or (`salaryAsk` is range-relative and no range was parsed from the posting) | Three of `a2830b9`'s four options are range-relative, and the fourth is NULL-able with no "don't ask" choice. Two different uncertainties with two different fixes — worked through in §4.4. |
| **Page content contradicts stored preferences** | the plan builder finds a required answer that contradicts a stored preference (e.g. computed ask < `minAnnualSalaryUsd`; posting requires on-site and `officeDaysOk` is false) | The epic's "default to pause rather than guess whenever page content and stored preferences appear to conflict". |
| **Prompt-injection attempt** | page text that reads as an instruction never reaches the model (§3) — but if layer 4 returns a `preferenceKey` the rule table forbids for that control, record it and pause | Makes an attempted injection a visible event rather than a silent one. |
| **Posting gone / closed / no form** | HTTP status, or no form found after resolution | `failed`, **not** `needs_human` — there is nothing the user can answer. Same reasoning as `SsrfBlockedError` being a hard failure. |

### 6.8 What a pause looks like

- Status `needs_human`, phase pre-submit, `submit_attempted_at IS NULL` →
  structurally resumable (§5.3).
- A durable, structured reason: a list of questions, each with the question
  text **exactly as the user would read it on the form**, the control shape
  (text / choice / multi-choice / file / date), and the option list where
  there is one. The existing `error` text column is the wrong home for
  this — it is a human sentence, and `applybot_jobs_error_explains_status`
  requires one. Keep `error` as the one-line summary and put the questions
  in their own table (`applybot_job_questions`, one row per question, FK to
  the job), which is also the shape a later answer bank can read (§4.3).
- The fill plan is recorded alongside, so the user sees what ApplyBot *did*
  decide, not only what it got stuck on. That is the reviewable artifact
  `prep_only` needs (§7.2) and it is also the best possible debugging
  record for an adapter bug.

---

## 7. Q5: submission mode

### 7.1 First, a correction

The ticket says "Four modes are being introduced (a2830b9, c23e757)". That
is not what those tickets do, and designing against it would have produced
the wrong thing:

- `a2830b9` (implemented, in review as of 2026-12-10) makes the **salary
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
| Worker is handed | `{ prepare }` only | `{ prepare, submit }` |
| Can reach the boundary | **No** — structurally (§5.5) | Yes, once |
| Pause rules | all of §6 | all of §6 |
| Visible bot check | pause | pause |
| Invisible bot check | n/a (never submits) | destination policy; default pause (§6.3) |
| Multi-page | pause | pause |
| Ends as | `succeeded`, with a fill plan and "ready for you to send" | `succeeded` / `needs_human` / `failed` per §5.4 |

**The honest problem with `prep_only`, which this design must not paper
over.** Nicole's mental model of it is "fill it and let me confirm". But
each job gets a fresh `BrowserContext`, nothing is written to disk
(`f8c096b`), and the context closes when the job ends — so *the filled form
does not survive the job*. "Filled and waiting for you to press Submit" is
only real if something holds the session open, and that something is
`389767f` (live view + take control), which is `owner:nicole` and unsplit.

Designing around that rather than waiting on it:

- **v1 `prep_only` = a reviewed plan, not a held session.** ApplyBot
  resolves the form, builds and validates the plan against the real form
  (so the user learns about every required question *before* they sit down),
  and the dashboard shows: the apply link, every answer it would have
  given, and every question it could not answer. The user applies in their
  own browser. Weaker than Nicole imagined, honest, and it touches nothing
  of `389767f`.
- **When `389767f` lands**, the same plan becomes the thing shown next to a
  live session that is already filled, and the user presses Submit in the
  live view. Nothing in the plan's shape has to change — which is why the
  plan is the durable artifact rather than the browser state.
- This should be said to Nicole plainly: *the "fill it and let me confirm"
  experience she wants needs the live-view ticket; until then prep_only is
  a dry run that tells her what the form will ask.*

### 7.3 The destination policy seam (this is where `e8ee08b` plugs in)

`e8ee08b` may conclude that some destinations should not be automated at
all. Build the seam now, leave the table nearly empty:

```
destinationPolicy(url, vendor) -> "automate" | "prepare_only" | "never"
```

Consulted in `prepare` step 2, before anything is filled. Defaults until
`e8ee08b` is decided, chosen so that every default is the cautious one and
her decision only ever *loosens* them:

- `never` — USAJOBS (login wall, §6.4), and any destination whose terms we
  know prohibit automated submission.
- `prepare_only` — any destination with an invisible bot check (i.e., on
  current evidence, all of them), and any vendor with no adapter.
- `automate` — nothing, until she says so.

Two things that belong in the same place because `e8ee08b` names them and
they are cheap: a **per-destination-domain rate limit** (so one user's run
is not a burst), and **disclosure text** on the preferences page. Neither is
in this design's scope to decide; both have an obvious home once she does.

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

### 9.4 Catching adapter drift against reality, without submitting

A manually-run operator script in the style of `verify-scoring.ts`:
`scripts/applybot-inspect-form.ts <url>` opens a real posting through the
real worker machinery, extracts the inventory, prints the fill plan and the
questions it would ask — and **fills nothing and clicks nothing**. Read-only
by construction: it is handed a `prepare` that stops after the plan. That
is how a human finds out Greenhouse redesigned, and it is also the fastest
way to debug a user's "it asked me something weird" report.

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
| **§1, the never-answer list** | the product's safety story | **This one does gate dispatch.** The ticket's own Notes say Q4, Q5 and the never-answer list need her sign-off before any child is dispatched. Children #1 and #3 touch neither (fixtures and schema), so they can start on PM authority; **#2 encodes the list in code and should wait for her yes.** |

Two specific questions I will not answer for her, because they are on the
never-answer list and the evidence says they decide whether autonomous
submission is possible at all:

1. **Required legal acknowledgements.** Measured: Vercel's Greenhouse form
   requires "I acknowledge that I have read and understand [the] Job
   Applicant Privacy Notice" and an accuracy attestation. Under §1 item 2
   ApplyBot will not tick those, which means that posting can never be
   submitted autonomously — it will always pause. Is that right (my
   recommendation: yes, and it is the honest version of the product), or
   does she want a one-time preference like "ApplyBot may acknowledge that
   I have read an employer's privacy notice on my behalf"? That is a real
   product choice with a real legal flavour and it is hers.
2. **Voluntary disclosures beyond our five columns.** Measured: real forms
   ask about sexual orientation, transgender identity, age band,
   neurodivergence, parent and refugee status — none of which we store.
   Default here is leave blank (§4.1), which is safe. Does she want the
   preferences page widened to cover them, or is "ApplyBot leaves anything
   it wasn't told blank" the answer she wants to be able to say out loud?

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
| **2** | ApplyBot: the fill plan — field inventory → preference mapping, pure, no browser | Pure functions: inventory in, plan out (`fill`/`ask`/`skip`). Encodes §1's never-answer rules, §4.1's table and §4.4's salary cases as code, including the §4.2 scoping principle (walk the inventory, never the preference model). Ships with hand-written inventory JSON so it does not wait on #1. | `hard` / `opus` (safety-critical rules) | `apps/api/src/applybot/fields/**` (new), `packages/shared/src/index.ts` (plan + question types), `apps/api/test/applybot-fill-plan.test.ts` (new) |
| **3** | ApplyBot: a pre-submit pause is a resumable state, and a submitted job is unrequeueable | Migration adding `submit_attempted_at` + the §5.3 CHECK, `applybot_job_questions`, and the resume operation whose predicate is pre-submit-only; `jobs.ts` changes. | `hard` / `opus` | new `apps/api/migrations/*`, `apps/api/src/applybot/jobs.ts`, `apps/api/test/applybot-*.test.ts`, `apps/api/test/migrate-*.test.ts` |
| **4** | ApplyBot: read the field inventory from the rendered DOM, per ATS | Vendor resolution from URL + DOM fingerprint, posting→apply-form resolution, the generic inventory reader, adapters for Greenhouse/Lever/Ashby, and the `destinationPolicy` seam with cautious defaults. | `hard` / `opus` | `apps/api/src/applybot/ats/**` (new), `apps/api/src/applybot/fields/inventory.ts`, tests against #1's fixtures |
| **5** | ApplyBot: `prepare` fills the form and verifies it, and cannot submit | Implements `ApplyBotSubmission.prepare`: fill, read back, resume attach, validation sweep, submit-control resolution; makes `submission` a `{prepare}`-or-`{prepare,submit}` union so `prep_only` cannot reach the boundary. | `hard` / `opus` | `apps/api/src/applybot/submission/**` (new), `apps/api/src/applybot/worker.ts`, tests |
| **6** | ApplyBot: surface the questions, collect the answers, resume the job | API routes + dashboard UI for "needs your input": the questions, the fill plan, answer collection, resume. Stores answers in the shape a later answer bank can read (§4.3), builds no matching. | `moderate` / `sonnet` | `apps/api/src/applybot/routes.ts` (new), `apps/web/src/pages/DashboardPage.tsx`, `apps/web/src/components/**`, `packages/shared` |
| **7** | ApplyBot: the enqueue route, and wire up the "Apply with ApplyBot" button | One POST route calling `enqueueApplyJob`, mapping its four outcomes to real responses; the dormant button (`ae8519d`) becomes live. Per-user queue state drives the button text. | `easy` / `sonnet` | `apps/api/src/applybot/routes.ts`, `apps/web/src/pages/DashboardPage.tsx` |
| **8** | ApplyBot: cross the submit boundary once, and prove whether it submitted | `submit` as a single click plus the §5.4 evidence test; `submit_on_behalf` wiring; the crash tests from §9.3. | `hard` / `opus` | `apps/api/src/applybot/submission/submit.ts`, `apps/api/src/applybot/worker.ts`, `apps/api/test/applybot-crash-retry.test.ts` |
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
- **#9** is parallel with everything once `e8ee08b` is decided; it only
  writes a table and some copy.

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
- **#3 is the sole writer of `jobs.ts`** in this sequence. Anything else
  needing a `jobs.ts` change waits for it, including the three open
  follow-ups (`e48ef3d`, `12ab682`) if they touch that file.
- `packages/shared/src/index.ts` is touched by #2, #6 and #7. #2 lands
  first and defines the types; the later two add to them. Worth flagging in
  each ticket as a known shared file rather than discovering it at merge.
- **#2 after `a2830b9` merges.** #2 encodes the salary rules against
  `salaryAsk` / `fixedSalaryAskUsd` and against `targetLocation` being gone,
  and `a2830b9` touches `packages/shared/src/index.ts` and the
  `application_preferences` migration chain — the same shared file #2
  extends. `a2830b9` is in review now, so this is a short wait rather than a
  blocker; if #2 has to start first it must be told to import the
  preference type rather than restate its fields, so the merge is additive.
  Same reasoning applies to `5284798` (`MAX_ANNUAL_SALARY_USD` moving into
  shared): #2 imports it, and must not land a fourth copy while that is in
  flight.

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
2. **"The same vendors host the application forms."** True of the form,
   false of the URL we stored. Greenhouse's `absolute_url` is sometimes the
   employer's own careers page with `?gh_jid=` (measured: Databricks,
   Figma), so posting→apply-form resolution is a real step that can cross
   origins. §3's layer 1 exists because of this.
3. **"An LLM reading the DOM" as an option.** Technically an option, but it
   is also the worst available prompt-injection posture, and the epic
   already flags injection as a must-design-for. The option worth arguing
   is "an LLM reading a distilled, text-only inventory and returning a
   preference key, never a value" — which is a different thing with
   different costs (20× cheaper, measured) and a different threat model.
   The ticket's framing nudges toward the dangerous version.
4. **Q4 assumes a pause state that does not exist.** `needs_human` today
   means exactly one thing — "I may have submitted and I don't know" — and
   is deliberately terminal and un-re-enqueueable. A pre-submit pause is
   the opposite: safe, resumable, and the common case. That is a schema
   change (§5.3), not a code change, and it also opens a hole in the
   existing boundary guarantee that needs closing in the same migration.
   This is the most consequential thing in the ticket that was not visible
   from the ticket.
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
