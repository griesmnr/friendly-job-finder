# Development Workflow

This project is run as an AI software team. Claude acts as **project manager**:
it owns the ticket backlog, dispatches implementation agents, gates every merge
behind adversarial review, and performs the merges itself.

**Audited against the repository 2026-12-24 (ticket `bf73329`) -- the first
time this file was ever checked rather than believed.** Every command
specific to this project's own workflow was run, with one exception
corrected below. **Not included in that claim** -- and this was true before
this audit and remains true after it, not something newly found -- are the
RTK reference tables further down, which list commands for stacks this repo
does not use (`rtk cargo build/check/clippy`, `rtk go test`, `rtk pytest`,
`rtk rspec`, `rtk rake test`, `rtk kubectl`, `rtk prisma`, `rtk next build`):
there is no Cargo, Go, Python, Ruby, Kubernetes or Next.js anywhere in this
monorepo, so none of those were or could be run here, and that is a
property of RTK's general documentation, not a claim this file makes about
them. Corrections are inline, dated, beside the claim they replace, in this
file's usual style: nothing was deleted, so a reader who remembers the old
rule can see it was retired rather than wonder whether they misremembered.

**What could NOT be verified, so that no one reads silence as a pass:** the
stranding counts (ten / sixteen / eighteen / twenty) and the six gate-run
timings 166-227s, all of which are PM observations from a session, not
reproducible measurements; RTK's advertised savings percentages; and the
"wall of text" remark attributed to Nicole in the Reporting section -- a grep
for that phrase finds no match anywhere in git-bug or the source tree, only
an unrelated code comment in `lever.ts`. A claim in those categories is
unchecked, not true.

**Corrected 2026-12-25 (review-fix pass on this same ticket, after a `fable`
adversarial review returned MERGE WITH FIXES): this list used to also carry
the full `apps/api` suite timing, the mutation-pinned floor-constant set, the
Node internal name `ConnectionsList::Expired`, and a claim that only "the
two" of Nicole's quotes were checkable -- all four turned out to be cheap to
check once actually attempted, which is exactly the lesson the RTK section
below draws about mutating `TAILORING_LENGTH_FLOOR_CHARS` instead of reading
the diff.** The full suite was run three times during this pass (twice in
this worktree, once on `main` in `/workspace`) -- see Test runner, below,
for all three runs' figures, which is also why the sentence above now says
"with one exception corrected" rather than "every command was run": the
2026-12-24 audit itself did not run it, this pass did. The floor-constant set
was re-derived against five tailoring test files and has moved since
2026-12-24 -- see the RTK section's CONSTANT-pinning note.
`ConnectionsList::Expired` is in the node binary -- see Known Traps. And on
Nicole's quotes: only ONE quote (the "infer" quote) is in the source tree,
appearing in three files (`apps/api/src/resumes/name.ts`,
`apps/api/src/resumes/routes.ts`, and `apps/api/test/resume-name.test.ts`,
each paraphrasing it slightly differently, which is why a single exact-text
grep for it finds only one of the three), not two separate quotes -- but
the feature-flag
quotes in the section below ("we really didn't need the feature flags..."
and "ApplyBot is a perfect use of the feature flag...") turn out to be two
fragments of the SAME remark, recorded in full in `git-bug show 2dd48a2`, and
so are verified too. That one was missed because the git-bug comment wraps
"we really" onto one line and "didn't need the feature flags" onto the next,
so a single-line grep for the joined phrase finds nothing -- the exact
anchor trap this file documents under RTK ("Anchor a comparison on a string
that occurs ONCE"), re-enacted against its own text while checking its own
text.

## Environment

- Claude runs inside a Docker container. Only the project folder is mounted at /workspace.
- Claude may commit but never pushes. There are no SSH keys or git credentials in the container. Nicole pushes from her Mac.
- Worktrees live in `.worktrees/` inside the repo, which is gitignored. Never write outside /workspace, because anything else vanishes when the container restarts.

## What This Product Is For

Nicole, 2026-12-29, asked for this to be written down so that ticket priority
can be argued against it rather than against whatever is most interesting to
build:

> "My absolute dream here is to make a thing that finds people a job... I
> really want it to help people find a job and know where they're at in their
> job search."

> "Intention is to serve job seekers by finding them a job. By whatever means
> possible. And it's our job to know what that person needs most of."

**Two halves, and they are not equal in difficulty.** *Finding them a job* is
the doing: search, score, tailor, apply, email recruiters. *Knowing where
they're at* is the state: a tracker that accumulates across months and knows
what happened. She is explicit that both are the product.

**The second half is the one a chat window cannot do, and it is the reason
this is an app at all.** Her own framing: Claude Duet can apply for her, search
for her, email recruiters for her and reply to her mail -- *"but it can't give
me a UI."* It starts fresh every time. **State between conversations is the
only thing here that is structurally unavailable to a better model**, so a
feature that makes the app remember is worth more than one that makes it act.

**The doing is more fun to build, and it shows.** On 2026-12-29 a single
evening of her own dogfooding found three defects, and **all three were
failures of knowing**: a rejection reported as an addition, a duplicate
application row, and a status email that vanished into an unrendered count.
When this list is next prioritised, weight that.

**Her own evidence about what works, which argues against the core loop.**
Recorded 2026-12-24: *"all of the actual positive movement that I've had has
just dropped into my lap, or been via conversation. So I don't know how much I
believe in grinding cold applications anymore."* She kept building anyway, and
said so. **But it means volume -- search, score, tailor, apply -- is the half
she doubts, and recruiter outreach (`7cb2f02`) is the first feature that serves
what she believes actually works.** Weight high-signal, human-attached leads
over raw throughput. Raise this as an argument, never as a veto: the tailoring
and ApplyBot lines are hers and they stay.

**What she keeps for herself**, in her words (`e8ee08b`): *"product, disclosure
and ethics, not implementation. Needs her judgment and she needs to be able to
explain it to the friends using this."* That explainability test is also what
`owner:nicole` means -- see the label conventions below.

**One thing named and not yet on the board:** she listed *replying to emails in
general* among what Duet does for her. Nothing here does that. `7cb2f02` is
outbound nudges only, deliberately -- a reply is a conversation already in
progress, where getting the tone wrong costs more than a cold opener does.

## Project Stack

**friendly-job-finder**: a job-application tracker and manager. Not a job
board — it tracks application status via a connected email account, surfaces
it on a dashboard, and runs application-assistant bots (branded "ApplyBot",
one word) that navigate to a job posting, fill out the application, **and
submit it when the user has asked for that** — pausing and surfacing to the
user on anything uncertain or explicitly disallowed by their preferences.
(The "and submit it" half was added 2026-12-30; see **ApplyBot submits**
below, which is the decision and the risk Nicole accepted, in her words.)

Decided 2026-12-08/09: v1 (core tracker + live search + match scoring) is
done and considered past. ApplyBot work has started — this was explicitly
out of v1 scope in the original decision below this line, which Nicole has
now superseded. Build ApplyBot for real multi-user use from the start (not
single-user-only): Nicole intends to have friends using this within weeks,
and that assumption is expensive to unwind later if built single-user-first.

- **Language/runtime**: TypeScript on Node 22.
- **Monorepo**: pnpm workspaces — `apps/api` (Fastify), `apps/web` (Vite +
  React), `packages/shared` for shared types/utilities. All three exist and
  are populated; the line that stood here said they did not exist yet, which
  was true only for the project's first few days.
- **Data/infra**: Postgres (docker-compose, dev profile). ApplyBot's job
  queue is a Postgres table (`applybot_jobs`, `FOR UPDATE SKIP LOCKED`),
  not a message broker — decided 2026-12-09 to keep deployment simple for
  a friends-scale app on cheap hosting (Railway). RabbitMQ was never
  actually defined in docker-compose.yml (only unused env vars existed on
  the `dev` service) — this line previously claimed otherwise.
- **Auth**: Google OAuth only — one consent flow grants both account
  identity and Gmail read access for status tracking (Outlook deferred).
  No separate/fallback sign-in method; a user without a Google account
  cannot use this app in v1. Decided 2026-12-03 after the magic-link +
  SendGrid/Resend system (built and merged earlier) turned out to be
  pointless friction given every real user needs to grant Gmail access
  anyway. Security-sensitive — `opus`-reviewed, not `sonnet`.
- **AI**: Anthropic API for resume parsing and/or email-status
  classification.
- **Test runner**: Vitest. **Not via `rtk vitest`** — that invokes `vitest`
  directly and fails here; this line used to say otherwise and contradicted
  the Session Recovery section further down. **Corrected 2026-12-24: that
  distance had grown since first written, and -- dropped as a line count on
  2026-12-25, since it moves every time this file is edited and was already
  wrong again by the time of its own correction -- there is a THIRD mention
  -- the RTK command table near the bottom of this file still lists
  `rtk vitest` and `rtk lint` as working commands. Both were re-run on
  2026-12-24 and both fail: `rtk lint` -> `Command "eslint" not found`,
  `rtk vitest` -> `Command "vitest" not found`.** The entry points are
  the pnpm workspace scripts, and `apps/api` additionally needs the test-DB
  guard's environment:

      rtk pnpm --filter @friendly-job-finder/web test
      ALLOW_TEST_DB_TRUNCATE=1 \
      POSTGRES_HOST=postgres-test POSTGRES_PORT=5432 \
      POSTGRES_USER=jobsearch_test POSTGRES_PASSWORD=jobsearch_test POSTGRES_DB=jobsearch_test \
      rtk pnpm --filter @friendly-job-finder/api test

  **To run ONE test, use `exec vitest`, not `test --`.** Measured
  2026-12-20: `pnpm --filter @friendly-job-finder/api test -- <file> -t
  '<name>'` does NOT filter -- it silently runs all 2,205 tests and takes
  2m40s. The form that works takes **2 seconds**:

      ALLOW_TEST_DB_TRUNCATE=1 POSTGRES_HOST=postgres-test POSTGRES_PORT=5432 \
      POSTGRES_USER=jobsearch_test POSTGRES_PASSWORD=jobsearch_test \
      POSTGRES_DB=jobsearch_test \
      pnpm --filter @friendly-job-finder/api exec vitest run \
        test/<file>.test.ts -t '<substring of the test name>'

  The path is relative to `apps/api`. This matters most for mutation testing,
  where the same test is run six or more times: an agent given the `test --`
  form ran the full suite repeatedly, hit eighteen minutes, and abandoned the
  measurement -- reporting success it had not established.

  **Both halves re-verified 2026-12-24; the COUNT above is stale.** The
  `test --` form still does not filter: run with a file that does not exist
  and a test name that does not exist, pnpm prints
  `vitest run -- src/nonexistent.test.ts -t no-such-test-name` and vitest
  then runs the entire suite -- the bare `--` makes vitest ignore everything
  after it. The `exec vitest` form took **2.1 seconds** on
  `test/dev-env.test.ts -t 'overrides a stale ambient value'` (1 passed, 79
  skipped), so "**2 seconds**" is exact. What has changed is the size:
  `apps/api` collects **3,004** tests as of 2026-12-24
  (`pnpm --filter @friendly-job-finder/api exec vitest list`), not 2,205.
  Note also that this bullet's two 2026-12-20 figures never agreed with each
  other -- **2,205** here against 2179 + 15 = **2,194** below -- so neither
  was ever usable as a baseline, only as an illustration of the shape.

  **Corrected 2026-12-25 (review-fix pass): "vitest then runs 39 of 39" was
  wrong and unitless -- 39 of 39 is some single file's count, not the run
  this paragraph describes.** Re-ran `pnpm --filter @friendly-job-finder/api
  test -- src/nonexistent.test.ts -t no-such-test-name` in this worktree:
  it runs the full suite, **110 test files (95 passed, 15 skipped), 3,003
  tests passed / 23 skipped (3,026 total)**, in 227.71s by vitest's own
  clock. Running the suite directly (no bogus `--` args) the same day gave
  the same 3,003/23/3,026 across the same 110 files in 211.74s -- same
  totals, run-to-run variance in timing only, both inside the 166-227s
  range this file already documents elsewhere.

  **These are a worktree's figures, and this worktree's branch is now 21
  commits behind `main`** (`git rev-list --count HEAD..main`, checked
  2026-12-25) -- a number that will itself be stale by the time anyone reads
  it, which is why what matters is the delta, not the count. Ran the same
  full suite in `/workspace` (`main`, clean) the same day: **110 files (95
  passed, 15 skipped), 3,010 passed / 22 skipped (3,032 total)**, 203.40s.
  `vitest list` on `main` collects **3,010**, exactly 6 more than this
  worktree's 3,004 -- six tests' worth of drift from the 21 commits, plus
  the one-test worktree/workspace split documented two paragraphs down. So:
  state `main`'s figure when it matters, not a worktree snapshot that reads
  as `main`'s once the worktree is gone at merge.

  **And the "omits skipped tests" explanation for the gap between the run
  total and the `vitest list` count was imprecise, verified against this
  worktree's own source today.** `vitest list` is a static collection: it
  evaluates `it.skipIf(...)` (used throughout `test/migrate*.test.ts`) at
  collection time and omits a test gated that way, but it cannot evaluate a
  *runtime* `ctx.skip(...)` call inside a test body -- `dev-env.test.ts:1021`
  is exactly that pattern -- so a runtime-skipped test is still listed. The
  reconciliation, checked line by line against `/tmp/api-test.log`: 15
  files are entirely `skipIf`'d (1 test each, 15 tests), 7 more
  `test/migrate*.test.ts` files mix passed and `skipIf`'d tests (7 more
  skipped tests among them), for **22 tests excluded from the static list**
  across all 22 `test/migrate*.test.ts` files
  -- exactly `3,026 - 3,004`. The one remaining skip, `dev-env.test.ts`'s
  `ctx.skip`, IS listed (that file contributes 80 entries to `vitest list`),
  which is why `3,004 = 3,003 passed + 1` rather than `3,003` even. All of
  this was measured the SAME day, in the same worktree, and reconciles
  exactly -- the previous version of this note said the three figures were
  "measured on different days" and "should not be read as internally
  consistent," which was wrong on both counts.

  **Superseded 2026-12-29 (ticket `455fa00`): the reconciliation above (22
  excluded = 15 fully-`skipIf`'d files + 7 mixed) was done under an
  incomplete method -- it never anchors the banner grep, so
  `test-db-guard.test.ts`'s own lines are mistakable for banner noise, which
  is what the correction below fixes. There is no missing TERM in the sum
  above: that file's tests are listed like any other, and reading this note
  as "the old sum forgot a population" is the exact wrong conclusion the
  correction below exists to retire.** It is kept as a dated snapshot, not deleted; read
  the method below for the current approach.

  **Corrected 2026-12-29 (ticket `455fa00`): the paragraph above never
  actually says how to turn `vitest list`'s raw output into a test count,
  and two of three agents reconciling `apps/api` counts the same night got
  that arithmetic wrong -- in OPPOSITE directions, not the same way: one
  subtracted zero banners and came out over by one; the other subtracted
  eleven as banner noise and came out under by ten. Same gap, not same
  error.** `vitest list` prints the `per-run-database.ts` setup banner into
  the same stream as the test names, so counting raw lines overcounts by
  however many banner lines there are -- and an agent who grepped for the
  bare substring `test-db` to find and strip that banner got **eleven**, not
  one, because the same substring also matches all ten LINES belonging to
  `test/helpers/test-db-guard.test.ts`. **The mechanism is the file PATH,
  not the test names: `vitest list` prefixes every test line with its file's
  path (`<path> > <describe> > <test name>`), and that path contains the
  string -- the test names themselves do not.** Stripped of their path
  prefix and searched on their own, those ten test names contain zero
  occurrences of `test-db`. The hazard generalises beyond this one file: **a
  token in a FILENAME matches once per test in that file**, which is why the
  unanchored count landed exactly on that file's test count (ten) rather
  than some arbitrary number -- and it is also why `^\[test-db\]` is a
  *sound* anchor rather than a merely lucky one: every test line begins with
  a path, so nothing but the banner line can begin with `[`. Verified today,
  this worktree, against

      ALLOW_TEST_DB_TRUNCATE=1 POSTGRES_HOST=postgres-test POSTGRES_PORT=5432 \
      POSTGRES_USER=jobsearch_test POSTGRES_PASSWORD=jobsearch_test POSTGRES_DB=jobsearch_test \
      pnpm --filter @friendly-job-finder/api exec vitest list

  Against that command's output: `grep -c "test-db"` (unanchored) returns **11**;
  `grep -c '^\[test-db\]'` (anchored on the real banner's literal prefix)
  returns **1** -- a count of today's run, not an invariant: `per-run-
  database.ts` also has a sweep-line `console.log` and a KEEP-line
  `console.log`, each printing its own `[test-db]`-prefixed line under
  conditions this run didn't hit (abandoned databases to sweep;
  `KEEP_TEST_DATABASE=1`), so a run that hits either would show more
  than one anchored banner line too. And of the unanchored 11, exactly
  **10** are lines whose FILE PATH is `test-db-guard.test.ts`, not banner
  noise at all and not matches against the test names themselves.
  Subtracting all 11 as "banner lines" throws away those same 10 real tests
  along with the one real banner line -- which is exactly the shape of a
  second finding recorded the same night, that `test-db-guard.test.ts`'s
  tests were "omitted by `vitest list` ... and nothing explains why."
  **They are not omitted.** Measured directly: the file is present and
  accounted for on both sides, 10 tests in the static list (confirmed by
  name, not just count) and 10 passed in a full run. There is no third
  population here; there is one unanchored grep matching its own test
  file -- the same instrument trap this file's RTK section already names
  ("Anchor a comparison on a string that occurs ONCE"), caught here against
  this file's own undocumented method, the way the RTK section's own anchor
  rule was once caught against this file's own text (see the top of this
  file).

  **One alternative explanation was raised and ruled out, same day: that
  extra banner lines land on stderr and only show up when a shell combines
  stdout and stderr.** Tested directly: `vitest list 2>/dev/null` (stdout
  only) still contains all 11 unanchored matches and the same single
  anchored banner; `vitest list >/dev/null` (stderr only) is **empty** --
  zero bytes. `per-run-database.ts` backs this up structurally: every
  banner it can print goes through `console.log`, which Node always routes
  to stdout, and there is no `console.error`/`console.warn` call anywhere
  in that file. So in this environment the count does not depend on which
  stream is captured; it depends only on anchoring the grep.

  **The method, stated plainly because it never was before. Prefer
  `vitest list --json=<path>` over counting raw lines at all** -- it writes
  a plain JSON array, one object per test, with no banner mixed into it
  (the banner still prints to stdout, just not into the file), which
  sidesteps the whole anchored-vs-unanchored grep question. Verified today:
  `vitest list --json=<path>` against the same invocation produced a
  3,640-element array -- identical to the raw-line method below, and with
  `test-db-guard.test.ts`'s 10 entries present in it by name, confirmed
  the same way. Use the line-counting form only when `--json` is not
  convenient:

      static count  =  (total lines of `vitest list`'s output)
                         − (lines matching the ANCHORED banner prefix
                            `^\[test-db\]` -- never the bare substring
                            `test-db`)
                      = (length of the `vitest list --json=<path>` array)

      run total      =  static count
                         + (tests gated with `it.skipIf(...)` /
                            `describe.skipIf(...)` that evaluated true at
                            COLLECTION time -- these are absent from
                            `vitest list` entirely, and present in a full
                            run as "skipped")

  A test using a runtime `ctx.skip(...)` inside its own body is NOT a third
  term in that sum: it IS collected and IS listed statically, exactly like a
  passing test, and only its run-time status differs. That part of the
  mechanism, described two paragraphs up, needed no correction.
  `dev-env.test.ts`'s "no .env present" case is the one example that FIRES
  in this environment, not the one example in this suite:
  `test/applybot-sandbox.test.ts` has three more runtime `ctx.skip()` sites
  (lines 546, 600, 640), each gated `if (!isRoot()) { ctx.skip(); }`. They
  didn't fire here only because this container runs as root (uid 0), so all
  29 of that file's tests listed and passed. On a non-root machine the same
  run would show 34 skipped, not 31, from this gap alone -- directly
  analogous to the `/workspace`-versus-worktree one-test split documented a
  couple of paragraphs below. Read "31 skipped" as this environment's
  figure, not a property of the suite.

  Demonstrated today, this worktree, with no leftover discrepancy:

  - `vitest list`: **3,641** raw lines − **1** banner = **3,640** static
    tests (command above).
  - Full run, JSON reporter (`pnpm --filter @friendly-job-finder/api exec
    vitest run --reporter=json --outputFile=<path>`), 467.6s by the
    reporter's own `startTime`/`endTime`: **3,639 passed + 31 skipped =
    3,670 total**.
  - The skipIf gap is **30**, every one of them in a `test/migrate*.test.ts`
    file: **20** files are entirely `skipIf`'d (1 test each), **8** more mix
    passed and `skipIf`'d tests (10 more skipped among them, two of those
    eight files contributing 2 each). That accounts for 28 of the 29
    `migrate*.test.ts` files; the 29th,
    `migrate-tailored-resume-offered-edits-ceiling.test.ts`, is presently
    the newest migration, so `!areTheseTheNewestMigrations()` is false
    there and its own rollback test runs (and is listed) instead of being
    skipped.
  - Reconciliation: **3,640 + 30 = 3,670** -- exact, zero residue, with
    `test-db-guard.test.ts` needing no separate line in the sum at all.

  These are today's (2026-12-29) numbers, from this ticket's own worktree,
  and will go stale exactly the way every earlier snapshot in this section
  did. The method above is what is meant to survive; the figures under it
  are not -- measure them again rather than citing these.

  **A worktree always reports one test differently from /workspace.**
  `apps/api/test/dev-env.test.ts` has a case conditional on `.env` being
  present, and `.env` exists only at the repo root, never in a worktree. So
  the same commit reads one higher on *passed* and one lower on *skipped* in
  /workspace than it does in `.worktrees/<id>` -- the TOTAL is identical. As
  of 2026-12-20 that is /workspace 2179 passed / 15 skipped versus a worktree
  2178 / 16. Three separate agents have each had to work this out and explain
  it in a report, and it reads exactly like a test the diff broke. State the
  worktree figure when dispatching, and compare totals, not the split.

  **Those numbers are a SNAPSHOT, not a baseline -- corrected 2026-12-24,
  because "state the worktree figure when dispatching" reads as an
  instruction to quote the only figure in the section.** The invariant is
  what travels: /workspace reads exactly **one higher on passed and one lower
  on skipped**, total identical. The figures do not travel. `apps/api`
  collected 2,205 tests on 2026-12-20 and **3,004** on 2026-12-24, and the
  pair quoted in the RTK section further down (2668/23 versus 2669/22) is a
  third snapshot from a third day. Three different totals now sit in this
  file and none of them is current. **Measure the figure at dispatch time;
  quote none of the ones written here.**

  The MECHANISM was re-verified 2026-12-24 and is unchanged:
  `apps/api/test/dev-env.test.ts:1020` reads
  `if (!existsSync(REPO_ROOT_DOTENV)) { ctx.skip("no .env present"); }`,
  `/workspace/.env` exists and no worktree has one.
- **Lint/format**: Biome (one tool, fast) — not ESLint+Prettier.
- **Frontend polish**: Tailwind CSS + shadcn/ui + Framer Motion, especially
  for the logged-out splash page — this should look sharp, not placeholder.
- **Task running**: plain pnpm workspace scripts (`pnpm -r build/test/lint`)
  — no Turborepo until the package count justifies it.
- Commands run through `rtk` (see the RTK section below) — build, test,
  lint, git, pnpm, every one of them, not a sample. **Except where this file
  says otherwise, which by 2026-12-24 is five places** -- noted here because
  "every one of them, not a sample" reads as absolute and the exceptions are
  hundreds of lines away: `rtk vitest` and `rtk lint` do not work here at all
  (two bullets up); `rtk git log -p` discards diff bodies and must not be
  used to search history; a RED suite must be re-run with plain `pnpm` to be
  diagnosable; and the single-test `exec vitest` form in this bullet is
  deliberately written without `rtk`.

## ApplyBot submits: decided by Nicole 2026-12-27, recorded 2026-12-30

**ApplyBot fills the form, and submits when the user selected
submit-on-behalf.** Her reversal, in her own words (ticket `fbf4c11`):

> "I know this is kind of going to go back on some stuff that I said before,
> because when you said before, I thought there was an issue with IPs, not
> PII, so I got confused. **I know it's a little risky, but I still want them
> to apply and fill stuff out for me.** I wanted to fill the form out, and if
> they've selected that I want it to submit, I'm hoping that it could still
> submit."

**THE RISK SHE ACCEPTED, recorded once so it is not re-litigated.** Every job
site this project has measured runs a check for automated traffic; there is
no way to know in advance whether a given visit gets flagged; and a flagged
submission may mean a real employer treats that application differently from
everyone else's. She heard exactly that and chose it. **The risk is now
DISCLOSED to the user on the preferences page rather than decided on their
behalf by a policy table.**

**DO NOT RE-DERIVE THE OLD POSTURE FROM THE OLD REASONING.** The destination
table used to answer `prepare_only` for every destination and
`AUTOMATE_ALLOWLIST` was deliberately empty, with a long, well-argued comment
saying so — and the evidence behind it (§2.2's bot-check measurement) is not
wrong. **What was wrong was who priced the risk.** The PM read that evidence
as "therefore never submit", presented the *PII* argument to her as the
primary reason when the shipped disclosure gave *bot detection*, and offered
her an option labelled **"Prepare, don't submit"** whose plain-English reading
("fills the form, stops before submit") is not what `prep_only` does. She
chose it reasonably and believed she had decided something she had not; the
PM then repeated that wrong description back to her three more times. **This
is rule 1 of "Working With Nicole" with a name and a date.** Re-adding a
blanket `prepare_only` row would be overturning her decision, not restoring a
default.

**What this did NOT change, and these are load-bearing:**

- **`submission_mode` stays genuinely two-valued.** A `prep_only` user still
  receives `{ plan }` — no `fill`, no `submit`, not even a property to call.
  Her decision is *"respect what the user selected"*, not "always submit",
  and she intends to test both: *"I am going to test both ways, like submit
  for me and then also the other way."*

  **SUPERSEDED 2027-01-01, and the supersession is the same label failure this
  file already documents, landing a second time.** She tested both ways that
  night. `submit_on_behalf` dead-ended on an attestation; `prep_only` read the
  form, typed nothing, and marked itself `succeeded` -- her words: *"it just
  sorta disappeared."* Told what `prep_only` actually does, she said: **"my
  understanding of prepare is what you're describing the third mode to be. So
  that's a requirements and communication problem. I don't think the prepare is
  going to get us anything, and I think we should abandon that mode and assume
  that I want the third mode."**

  **So "the other way" in her quote above never meant `prep_only`.** It meant
  *fill everything, stop before submitting, I click submit myself* -- a mode
  that does not exist. `prep_only` is retired; see `389767f`, which she funded
  the same night.

  **Two things to take from this rather than one.** First, she blamed herself
  (*"I guess I have to maybe be more attentive"*) and she was not at fault: the
  option text IS the decision, and it lied -- rule 1 below. Second, and this is
  the part the file did not already carry: **the PM repeated the wrong
  description for weeks while the correction sat in this very file.** The
  2026-12-27 entry fixed the DOCUMENTATION of the label; nobody fixed the label.
  A correction recorded beside a failure does not propagate to the product.

  **And the fact that makes her third mode a different project than it sounds:**
  `browser-job.ts:286` closes the browser when the job ends, so filling a form
  and stopping leaves nothing for her to click. That is why she chose to keep
  the session alive and click into it, and why fill-and-stop cannot be built as
  a mode flag alone.
- **`never` stays for USAJOBS** (login wall) and for anything unparseable or
  non-http(s). Never in question.
- **The visible-CAPTCHA pause stays unconditional**, and so does the
  **legal-attestation pause** — she declined both escape hatches on
  2026-12-10 and re-derived the rule herself on 2026-12-27: *"it's a
  liability to answer, like, I confirm that I'm 18 or older or whatever, for
  legal reasons."* So submit-on-behalf means *fill everything fillable, pause
  at the attestation, the user clears it, then submit*. Not unattended
  end-to-end submission, and on most real postings it never will be.
  **Corrected 2026-12-30 (`3d38caf`, `opus` review): both halves of that
  sentence were wrong, not only "then submit."** `fill` pauses on ANY
  unanswered question before it writes anything, so on a posting with a
  required attestation ApplyBot types and attaches *nothing* — the
  employer's page sees exactly what `prep_only` would show it, though the
  job itself ends `needs_human` with a card to clear, not `succeeded`. And
  the pause does not end the job; it leaves the row resumable (§5.3), but
  no browser session stays open for the user to step into — so they
  finish that application themselves, in their own browser. Her
  decision to let ApplyBot submit is unchanged — only the mechanics were
  wrong. See `docs/applybot-form-filling.md` §7.4 for the code.
- **The write-once `submit_attempted_at` trigger** (migration
  `1798700000000`, `ENABLE ALWAYS`) guarantees at most ONE submit attempt per
  application. **This decision makes that guarantee more important, not less.
  Do not route around it.**

**AND THE COPY RULE THIS TICKET EXISTS TO ENFORCE, because it is the part
most likely to go wrong again.** The preferences-page disclosure stated as
FACT that ApplyBot *"does not type anything into the page"* and that
*"ApplyBot doesn't do it"*. Both became false on one policy edit. **A
user-facing claim must describe what the user's own setting DOES, never a
build state.** "Right now ApplyBot never submits" was a build state dressed
as a product fact, and it outlived the behaviour it described. A test now
bans the retired sentences across `apps/web/src` and requires the true ones;
when a gate opens next, check that no copy anywhere has just become a lie.

## Feature Flags: only when Nicole asks

**Do not add a feature flag unless Nicole explicitly asks for one.** Stated
2026-12-23, after `GMAIL_EMAIL_TOOLS_UI_ENABLED` was removed (ticket
`2dd48a2`):

> "we really didn't need the feature flags since I was doing only local
> development ... I was just hoping that it would disappear, but I should have
> explicitly said that."

She is the only user, she develops locally, and she pushes from her own Mac.
A flag protecting her from her own in-progress work buys nothing and costs
something real: she kept `GMAIL_EMAIL_TOOLS_UI_ENABLED` flipped to `true` as
an uncommitted edit while `features.test.ts` asserted it shipped `false`, so
**every gate run had to check the file out and restore it afterwards**. Three
gate runs were confused by it and two adversarial reviewers independently had
to diagnose it as a false red.

**The legitimate case, in her words: "ApplyBot is a perfect use of the feature
flag because we are not sure when we're coming back to that."** So the test is
not risk, it is *schedule uncertainty* -- a flag is right when work is parked
for an unknown length of time and its half-built UI would otherwise be
reachable. `APPLYBOT_UI_ENABLED` stays for exactly that reason.

**Corrected 2026-12-31 (ticket `e5e0f10`, merged as `9be7fa38`): that reason
has expired, and Nicole said so.** The flag itself stays -- the constant, every
gate site, and a one-character flip back -- but it now ships **`true`**, because
the condition that justified `false` was schedule uncertainty and nobody is
uncertain when we are coming back to ApplyBot: it is what she dogfoods daily.
Asked directly, she chose "ship true". So the sentence above still describes why
the FLAG exists; it no longer describes why its value was `false`. Note the
shape of this correction, because the Feature Flags rule invites it: a flag's
justification can expire while the flag is still the right mechanism, and the
value is the part that goes stale.

**A flow preference is not a feature flag.** Her distinction, same
conversation. `lastSearchRun !== null` -- the rule that the email-tools
section does not appear until the user has run at least one search -- reads
like a gate but describes the *product*. It survives; the flag around it did
not. When removing a flag, check whether the condition next to it is
describing our uncertainty about shipping or describing how the thing is meant
to behave. Only the first kind comes out.

## Model Roster and Escalation Ladder

Weakest to strongest: haiku → sonnet → opus → fable

- **Default to the weakest model that can do the job.** Most implementation work is `sonnet`.
- `haiku`: mechanical, fully specified edits (renames, formatting, boilerplate, one-line fixes).
- `sonnet`: the workhorse. Features, tests, refactors, docs, most reviews.
- `opus`: only when the extra capability is actually needed: cross-cutting architecture, subtle correctness, tricky debugging, security-sensitive code, or reviewing `sonnet` work.
- `fable`: the hardest reasoning on the board, and reviewing `opus` work.

Escalate when the task is _hard_, not when it is _high-stakes_. High stakes are handled by the review gate.

## git-bug Ticket Conventions

All design issues, implementation tasks and bugs live in git-bug. Nothing gets implemented without a ticket.

    git-bug bug new -t "TITLE" -m "BODY" --non-interactive
    git-bug bug label new <BUG_ID> "label"
    git-bug bug
    git-bug bug show <BUG_ID>
    git-bug bug status close <BUG_ID>

Every ticket carries exactly one of each:

- `type:` design, task, bug, chore, docs
- `difficulty:` trivial, easy, moderate, hard, research
- `model:` haiku, sonnet, opus, fable
- `owner:` nicole or agent. `owner:nicole` tickets are the ones Nicole writes herself, or reviews line by line, because she needs to be able to explain them. They are never dispatched to an agent unassisted.

Optional: `area:<component>`, `epic` (a parent that must be split), `blocked`.

`difficulty:` and `model:` are set by the PM at creation. If an agent reports a ticket was mislabelled, the PM re-labels and re-dispatches.

Ticket body: Context (why it exists), Scope (what's in and out), Acceptance criteria (checkable, including which tests must pass), Notes (likely files, gotchas).

Break larger tickets into smaller ones whenever practical. Label the parent `epic` and reference it in each child. Epics are never implemented directly.

## Parallel Work: Git Worktrees

Every ticket gets its own worktree and branch. Agents never work in /workspace directly and never touch `main`.

    git worktree add .worktrees/<bug-id-short> -b ticket/<bug-id-short>-<slug>
    git worktree remove .worktrees/<bug-id-short>

- One ticket, one worktree, one branch.
- Before parallel dispatch, check tickets don't touch overlapping files. Overlapping tickets are serialized.
- Remove worktrees after merge or abandonment.

## Agent Orchestration

- **Maximum 4–6 agents in flight.** Prefer 4. **Count by weight, not by
  number:** four concurrent `opus`/`fable` agents exhausted the session rate
  limit on 2026-12-10 and killed three of them mid-work (one mid-build, one
  mid-test-write, one just starting a review). Prefer at most **two** heavy
  agents at once, filling the remaining slots with `haiku`/`sonnet` work.
  Nothing was lost — the WIP was recoverable — but an hour of three agents'
  work was in limbo, and a dead agent still has to be briefed back to where
  it was.
- **Allocate migration timestamps before dispatch, not in the agent.** Two
  tickets dispatched in parallel on 2026-12-10 both created
  `1797500000000_*`, because each correctly picked "later than the newest
  migration on main" and neither could see the other's branch. The one
  already in review kept the slot; the other had to rename. When dispatching
  any ticket that may add a migration, state its reserved timestamp in the
  prompt, and bump the reservation for each subsequent dispatch.
- **Never dispatch a foundation and its consumer at the same time.** Same
  day: the usage-recording decorator (838fca8) and the ApplyBot field-mapping
  call site that records through it (1a7b0e8) went out together, and both
  started editing `src/integrations/anthropic/`. The consumer had begun
  inventing its own version of the seam. Serialize: the foundation lands, the
  consumer adopts it. A file-overlap check catches this only if you run it
  against what the tickets will CREATE, not just what they will edit.
- **Before dispatching a ticket that CONTINUES earlier work, check that the
  earlier work is on `main`.** On 2026-12-23 ticket `8d85c3d` was dispatched to
  fix a defect in `spikes/0641e62-docx-insertion/insert-engine.mjs` — a file
  that does not exist on `main`, because `0641e62` and `6732623` are both still
  open and unmerged. The agent discovered this itself, merged both branches
  into its own to obtain the file, and said so clearly, which was the right
  call. But the result is that merging the small fix now also merges two spike
  branches that were deliberately left unmerged — one of them explicitly gated
  on Nicole's answers to `ccec216`. A one-line check (`git log main --oneline --
  <path>`, or just `ls` the path on `main`) before dispatch would have turned a
  silent three-way coupling into a deliberate sequencing decision. The file
  overlap check in the bullet above does not catch this: the overlap is with
  `main`'s ABSENCE of a file, not with another in-flight ticket.

  **Status corrected 2026-12-24: `0641e62` and `6732623` are now both CLOSED
  and merged, and `spikes/0641e62-docx-insertion/insert-engine.mjs` IS on
  `main`.** The present-tense claim above ("are both still open and
  unmerged") was true on 2026-12-23 and is not true now; the three-way
  coupling it describes resolved by the spikes landing. `ccec216` is still
  open. The lesson -- check the predecessor is on `main` before dispatch --
  is unaffected; only the example has moved on.

- **STRANDING ON A TEST RUN -- read this line and you have the rule.**
  The rule: pass `timeout: 600000` on the Bash call that runs a full suite,
  and commit before the run and again after every round of changes --
  neither prevents a stranding, but together they are what makes one cost a
  ping instead of hours. Read points 1-4; point 5 is background.

  **1. The mechanism.** **THE ROOT CAUSE, FOUND 2026-12-24 AFTER TWENTY
  STRANDINGS: "foreground" is auto-backgrounded at two minutes.** The Bash
  tool's default timeout is **120000 ms**. The `apps/api` suite takes **166
  to 227 seconds** -- six gate runs measured that day: 166, 182, 194, 201,
  212, 227. **So a suite launched in good faith as a foreground run exceeds
  the default timeout and the harness moves it to the background, every
  single time.** Stranding number twenty said so explicitly: *"I started the
  full suite, but it exceeded the 2-minute tool timeout and the harness moved
  it to background."* That agent had followed the instruction exactly.

  This reframes the whole problem. A share of the twenty -- probably most --
  were not agents ignoring the rule. They were agents obeying it and being
  overridden by a default they were never told about, then correctly
  concluding that a backgrounded job would notify them.

  **2. `timeout: 600000` -- the right instruction, but not a preventive.**
  Put `timeout: 600000` on any Bash call running a full suite. Say that in
  the dispatch prompt, in those words, because "foreground" is not something
  the agent fully controls and "don't background it" is advice it cannot
  follow.

  **AWARENESS OF THE TRAP PRODUCES A WORKAROUND WITH THE SAME DEFECT.**
  Stranding twenty-nine, an hour after twenty-eight, same night. That agent
  wrote: *"I've started a background watcher polling the full suite's output;
  it will notify me when it finishes (I'm monitoring via an explicit polling
  loop, **not relying on a bare background-task promise, per the known
  stranding trap**)."*

  It named the trap, in the prompt's own words, and then built something that
  fails identically -- because **a polling loop requires the agent to be
  running in order to poll.** The turn ends, nothing executes the loop, and
  the watcher is not watching.

  **The general form, which is the transferable part: any mechanism that
  depends on the agent being alive to observe a result cannot report a result
  that arrives after the agent stops.** A watcher, a poll loop, a `Monitor`
  task, a second background job checking the first -- all the same. The only
  thing that works is not stopping, which means the suite must finish *inside
  a tool call that is still open*. That is what `timeout: 600000` buys and the
  only thing that does.

  So a prompt that explains the trap can make this **worse**, not better: an
  agent that understands the failure mode will engineer around it, and the
  engineering is where the defect reappears, now dressed as diligence. Put
  `timeout: 600000` in the prompt as an instruction to follow, not as a
  problem to solve.

  **WHY wording fails, found 2026-12-29 and the first causal explanation
  this section has had.** Stranding number twenty-eight (the `340ed9b`
  review-fix agent) reported: *"The full suite run is executing in the
  background (task `b90nmw00e`); I'll wait for its completion notification
  **since the tool confirmed it will notify me**."*

  **The agent did not merely choose to background the run -- the tool told
  it, affirmatively, that it would be notified.** That confirmation
  describes a capability the MAIN session has and a subagent does not. So
  an agent weighing a dispatch prompt's warning against an explicit
  assurance from the tool in front of it will believe the tool, and it is
  reasonable to do so. Every prompt-side instruction is arguing against a
  direct confirmation, which is why none of them hold.

  This does not change the remedy -- `timeout: 600000`, and commit first --
  but it retires the idea that a better-worded warning is available. The
  warning is not competing with the agent's judgement; it is competing with
  the harness.

  **This was first written as "the instruction that actually works," which
  is now too strong -- corrected 2026-12-25/26, in exactly the way this
  section already learned once about the mechanism sentence in point 5
  below.** Strandings twenty-five, twenty-six and twenty-seven all carried
  the mechanism, the consequence and `timeout: 600000` in bold at the top of
  the dispatch prompt, and all three stranded anyway. **Twenty-seven
  strandings, zero prevented by wording of any kind.** Keep putting
  `timeout: 600000` in prompts -- it costs one line, and it is the correct
  thing to say -- but do not expect it to stop a stranding from happening.

  **3. Commit before the run, and again after every round.** An agent that
  commits its WIP before launching a long test run and then strands itself
  costs a ping; one that does not costs a blind WIP commit by the PM and
  risks hours. **Sharpened 2026-12-26, the first crack in this record:**
  containment held in every case but one, where the agent made only its
  first commit before launching the suite and then kept working for an hour
  without committing again, so part of its work was still uncommitted when it
  stranded. Nothing was ultimately lost, but the honest claim is no longer
  "containment has never failed" -- it is that committing once at the start
  is not enough. Commit before the run, and commit again after each round of
  changes.

  **4. The PM-side containment.** **A REVIEWER has nothing to commit, so the
  commit-first containment does not cover it.** Its work is analysis, and
  that lives in its transcript, which survives -- so a ping recovers it at
  the cost of one round trip. But the containment only works if the PM
  NOTICES, and a stranded reviewer's completion notification looks like a
  finished review until you read it: stranding sixteen's entire result was a
  sentence about waiting for notifications. **Read what a review actually
  returned before treating it as a verdict**, and re-check the worktree is
  clean and committed, which is what tells you the stranding was free.

  **A reviewer that has returned a verdict may still be LIVE. Do not send a
  fix into a worktree its reviewer is still reading.** Same ticket
  (`0800f45`), same day: the PM pinged the stranded reviewer back and, in the
  same breath, sent the one-clause fix to the implementer. The reviewer
  continued past its own verdict, watched a commit appear underneath it, and
  asked -- correctly -- whether that was a deliberate follow-up or an
  unrelated concurrent touch. It then re-verified against the final state and
  named the right merge candidate, so nothing was lost. But the review and the
  fix were editing and reading one tree at the same time, and a minute's
  different timing would have had the reviewer diffing a moving target. Let
  the reviewer go quiet first, or tell it explicitly that a fix is incoming
  and which commit to treat as the candidate.

  **5. The history** -- reordered 2026-12-26 (ticket `0d5e522`) so the
  mechanism and the two things that make a stranding cheap come first and
  this chronology, written across 2026-12-15 to 2026-12-24 in the order it
  was learned, comes last. Read it for context, not for instruction -- later
  paragraphs in it retire earlier ones, and none of it should be read before
  points 1-4 above.

  **The stranding counts throughout this entry are running totals from
  different hours of different days, not three measurements of one thing**
  -- ten, then sixteen, then eighteen, then twenty, as the day went on. They
  are not reconcilable with each other and were never meant to be; read each
  as "as of when that paragraph was written".

  Never let an agent background a long test run and then wait for it. Five
  agents stranded themselves this way on 2026-12-15/16: each backgrounded a
  suite, then stopped to wait for a completion notification that never came
  because nothing was tracking the job. Every one had to be pinged back. The
  apps/api suite takes about three minutes and apps/web takes seconds, so
  backgrounding buys nothing. Say so in the dispatch prompt: run tests in the
  FOREGROUND and wait for them.

  **Corrected 2026-12-24, then corrected again 2026-12-25 -- the first
  correction was itself the contention-report-as-defect-report mistake Merge
  Authority rule 5 warns about.** The 2026-12-24 note measured apps/web at 51
  seconds wall clock (753 tests, 18 files, all green) and called the original
  "seconds" claim wrong on that basis -- but that run had four other vitest
  processes already on the machine. Checked `ps` for other vitest processes before
  re-measuring on 2026-12-25 (none running), then ran
  `pnpm --filter @friendly-job-finder/web test` quiet: **753/753 tests, 18
  files, 19.79s by vitest's own clock (21s wall)**. (The `fable` reviewer's
  own quiet measurement, separately, was 18s -- close enough to this run's
  19.79s/21s that the two are consistent with normal run-to-run variance,
  not a disagreement worth chasing further.) So the original "apps/web
  takes seconds" was defensible after all: ~18-21s quiet, 51s under four
  concurrent suites, either one comfortably inside the 120-second default
  timeout. The conclusion of this bullet survives either way; what changed
  is which number should be trusted as the baseline.

  **Tell every agent to COMMIT BEFORE running a long suite.** The
  foreground-only rule above has now failed **ten times**, across every model
  on the roster, despite being stated at the top of each dispatch prompt in
  bold. Telling them harder does not work. What does work is making the
  failure harmless: an agent that commits its WIP before launching a
  three-minute test run and then strands itself costs a ping, while one that
  does not costs a blind WIP commit by the PM and risks hours. Two agents have
  already needed rescuing that way (`4b32bc9`, `cfb31a6` -- **these two are
  COMMIT SHAs, not ticket IDs**; every other seven-hex id in this file is a
  git-bug id, so `git-bug bug show 4b32bc9` fails and looks like a dead
  reference. Both are the PM's blind WIP commits, titled
  `WIP (<ticket>): ... committed by the PM`. Noted 2026-12-24), and on
  2026-12-23 a third stranded with a modified test file and **no commits on
  its branch at all**.

  So put both instructions in: run tests in the foreground, AND commit
  anything you have before you run them. Prevention has a 90% failure rate
  here; containment has not failed yet.

  **Two corrections to that last sentence, both from later the same day.**
  (1) "Run tests in the foreground" is not an instruction an agent can
  follow -- see point 1 above (the mechanism); the sentence that replaces it
  is `timeout: 600000` (point 2 above). (2) "Containment has not failed yet"
  is true only where there is something to commit: a REVIEWER has nothing to
  commit, so commit-first does not cover it at all (see point 4 above).
  Containment has not failed; it has a hole.

  **COMMIT BEFORE MUTATING, TOO -- for a different reason.** The mutation
  procedure this project uses says to restore with
  `git checkout HEAD -- <file>`. That is only safe when the work you are
  protecting is already committed. On 2026-12-24 the `3387ba3` implementer
  ran exactly that restore while its own three fixes were still uncommitted
  and HEAD was the pre-fix commit, so **the restore reverted the fixes, not
  just the mutant.** It caught this immediately from `git status`, rebuilt
  the edits and confirmed them byte-identical by sha256, so nothing was lost
  -- but the hazard is built into the procedure, not into the agent. Commit
  the fix, THEN mutate; `git checkout HEAD --` then restores the fix instead
  of destroying it.

  **State the MECHANISM, not the prohibition.** Stranding number sixteen, on
  2026-12-24, was the `sonnet` reviewer of `0800f45` -- whose prompt said *"Run
  it in the FOREGROUND and wait (~3 min)"* in bold, which it read and then
  ignored, parking on a `Monitor` task and a background wait. What got it
  moving again was not repeating the rule but explaining why the rule exists:
  **nothing is tracking that job, so no notification will ever arrive and the
  wait is infinite.** An agent told "do not background" weighs it against its
  own judgement that backgrounding is tidier; an agent told "backgrounding
  deadlocks you" has nothing to weigh. Put the mechanism in the prompt.

  **CORRECTED THE SAME DAY: as a PREVENTIVE it does not work either.**
  Strandings seventeen and eighteen followed within the hour. Eighteen was the
  `sonnet` implementer of `3387ba3`, whose dispatch prompt carried the
  mechanism sentence verbatim -- "nothing tracks those jobs here, so no
  notification will ever arrive and you will wait forever" -- in bold, and it
  backgrounded the suite anyway. So the honest claim is narrower than the one
  first written here: **the mechanism works as a RECOVERY ping, where it has
  unstranded every agent on the first try. It does not measurably work as
  prevention.** Keep putting it in prompts, because it costs one sentence; do
  not expect it to hold. Containment -- commit first, and the PM watching for
  a completion notification that is really a stranding -- is still the only
  thing carrying the load. Eighteen strandings, zero prevented by wording.

- **A SCRATCHPAD DIRECTORY INSIDE A WORKTREE GETS COMMITTED BY `git add -A`.**
  Found twice on 2026-12-29, in two different shapes, on two different
  tickets. Agents have started putting mutation harnesses at
  `<worktree>/scratchpad/<ticket>-mut/` -- which is NOT the session scratchpad
  under `/tmp`, but a real untracked directory inside the repository working
  tree.

  **Shape one (nuisance):** `git worktree remove` refuses while it is there,
  so the PM has to clear it or force the removal.

  **Shape two (nearly shipped 688KB to `main`):** the `c5a5100` comment-fix
  agent ran a blanket add and swept in **18 files belonging to a DIFFERENT
  agent** -- the reviewer's `m1.py`-`m6.py`, `mutate.sh`, and sixteen vitest
  and build logs -- alongside its one legitimate 16-line source change. It had
  been told explicitly to leave that directory alone.

  **Why its own verification missed it, which is the transferable part:** it
  checked `git diff HEAD -- apps/web/src/pages/DashboardPage.tsx`, scoped to
  the one file it had edited, and got a clean result -- correctly, for that
  file. **The scope it passed is exactly what hid the other seventeen.** A
  diff check scoped to the path you already trust cannot tell you what else
  you staged.

  So: **stage by explicit path, never `git add -A` or `git add .`**, and
  verify a commit's contents with `git show HEAD --name-only --format=""`
  rather than a path-scoped diff. Prefer the session scratchpad at
  `/tmp/claude-.../scratchpad/<ticket>-.../` over anywhere inside a worktree;
  if a harness must live in the worktree, it still must never be staged.

- **Every agent's description names its model**, like `[sonnet] implement config loader` or `[opus] adversarial review auth`. The model parameter must match the description and the ticket's `model:` label.
- Each agent prompt states the bug ID, worktree path and branch, acceptance criteria, and to commit on that branch only.
- Agents do not merge, do not create tickets, and report back.
- **Added 2026-12-30: Agents do not write git-bug comments.** Report findings to the PM; the PM writes to git-bug and owns the durable record.

## Adversarial Review Gate

**No branch merges without adversarial review by the next stronger model.** Not skippable for small changes.

- haiku work → reviewed by sonnet
- sonnet → opus
- opus → fable
- fable → opus (independent peer)

The reviewer's job is to find reasons the change should NOT merge. It must report:

- correctness failures with a concrete failing scenario
- unmet or falsely claimed acceptance criteria
- missing test coverage for the change's edge cases
- scope creep beyond the ticket
- a verdict: **MERGE**, **MERGE WITH FIXES**, or **REJECT**, with reasons

The reviewer runs in the implementer's worktree and reads the actual diff (`git diff main...HEAD`), not the agent's summary.

**Record the verdict in git-bug the moment the review returns — not at merge
time, and not only when it is bad news.** One comment on the ticket: the
verdict, the findings that drove it, and anything left unfixed. **Write that
comment with `-m`, never `-F <file>`** -- `-F` strips every markdown heading,
which is usually where the verdict line sits; see the Known Traps subsection
on it, and verify the write with `--format json` (added 2026-12-29, ticket
`a742d3c`, after it deleted a live verdict). **Added 2026-12-30: git-bug takes
a repository-wide lock and concurrent writes fail rather than queue; that
verification catches write failures too.** The collision is more likely the
better the PM behaves — multiple agents in flight, verdicts recorded promptly.
Until that comment exists the reviewer's reasoning lives only in the PM's session
context, and that context does not survive a container recreate.

**ADDED 2026-12-31, after this failed TWICE IN ONE SESSION on two different
tickets (`9e93d4b` and `f4caf89`), both caught by the NEXT reviewer rather than
by the PM: when a review returns MERGE WITH FIXES, DISPATCHING THE FIX FEELS
LIKE ACTING ON THE VERDICT, so the recording step gets skipped.** That is the
mechanism, and it is specific to the MERGE WITH FIXES case -- a plain MERGE gets
recorded because the merge itself is the next action and the comment is written
beside it, while MERGE WITH FIXES hands the PM something urgent to do instead.
Both times the durable record showed a branch with fixes applied and no recorded
reason for them, and both times a later reviewer opened the ticket, found no
verdict, and said so in its report (`git-bug bug show <id> --format json` and
count the comments: it is cheap for a reviewer to check, which is why they
catch it).

**So: write the verdict comment BEFORE dispatching the fix, not after.** Not as
a matter of tidiness -- the fix prompt is itself written from the verdict, so
the material is already in hand at exactly that moment, and five minutes later
it is spread across a dispatch prompt and a session that will not survive a
recreate.

Ticket 16bc82a now persists the transcript across a rebuild, which weakens
that last sentence without weakening the rule. **Do not relax it.** The
transcript is still gone on the first recreate after 16bc82a, on any fresh
clone, and any time the volume is removed; a transcript that was SIGKILLed
mid-turn may not come back cleanly; and a verdict that lives only in a
conversation is unreadable to Nicole and to every future session either way.
git-bug is the durable record. The session is not.

This is not hypothetical. On 2026-12-15 `recreate.sh` replaced the dev
container while two reviewed branches were waiting at the gate (9627a52 and
bcbb1ee). Both came back with their worktrees clean and their review-fix
commits intact, so the review demonstrably *had* happened — but with no
verdict on either ticket there was nothing the gate could verify, and both
had to be re-reviewed from scratch. The code was never at risk for a moment;
only the decision about it was.

Treat git and git-bug as the only durable state. Anything that exists only in
conversation is already lost.

## Merge Authority

Claude, as PM, makes the final merge decision and performs the merge. It merges only when:

1. Acceptance criteria are verified against the diff, not the agent's self-report.
2. Review returned MERGE, or MERGE WITH FIXES and the fixes were made and re-reviewed.
3. Build, tests and lint pass — the **full test suite of every package the diff
   touches**, not only the tests near the change. A change can invalidate a test
   in a file it never opens: a fixture built inline and passed through
   `JSON.stringify` is invisible to the compiler, so adding a required field to a
   shared response type breaks it silently. This has now gone wrong twice
   (7d905d5, and 5326e01 which left `main` red — see 9f4da16). Scoping the gate's
   test run to the diff is how both happened.
4. The diff is within the ticket's scope.
5. `main` is green before the merge and green after it. If `main` is already red,
   the fix for that goes first, as its own ticket — never merge on top of a red
   `main` and plan to sort it out later.

   **Run the gate with no agents active, and never trust a red main until you
   have checked for concurrent test runs.** On 2026-12-16 a post-merge gate
   came back red -- one apps/api failure and four apps/web failures -- with
   seven concurrent vitest processes on the machine because another agent was
   running its own suite. Both files passed in isolation (79/79 and 134/134)
   and the re-run with the machine quiet was fully green. apps/web tests touch
   no database at all, so this is not only the shared-Postgres problem in
   ticket fcfd39a: concurrent suites cause CPU and timeout contention that
   fails `waitFor`-based React tests too. The danger is specific -- rule 5 says
   a red main is fixed before anything else, so the disciplined response to
   that false red was to revert a correct, fully reviewed merge. Before acting
   on a red gate: check `ps` for other vitest processes, re-run the failing
   file in isolation, and re-run the suite once the machine is quiet. A red
   that only appears under load is a contention report, not a defect report.

   **Corrected 2026-12-24: `fcfd39a` is CLOSED and its fix has landed, so the
   shared-Postgres half of that sentence no longer describes the stack.**
   Every run now gets its own database -- `apps/api/test/setup/per-run-
   database.ts` creates, migrates and drops one per run, and a run announces
   it (`[test-db] this run has its own database: vt_<worktree>_p<pid>_..._test`).
   So concurrent suites no longer corrupt each other's rows. What remains --
   and what this rule is really about -- is CPU and timeout contention, which
   fcfd39a never addressed and which still fails `waitFor`-based apps/web
   tests that touch no database at all. The advice is unchanged; the cause is
   now only the second one.

   **Corrected 2026-12-28 (`d5fbb00`): "check `ps` for other vitest processes"
   above does not say HOW, and the obvious way to check is wrong.** Use this
   form, which keys on the executable name (`comm`), not just the args, so a
   process whose *arguments* merely mention vitest is excluded:

       ps -eo pid,comm,args | awk '$2 ~ /^node/ && /vitest/'

   Empty output means quiet; any line means a real vitest process is running.

   **Do not use this instead** -- it is the idiom that looks right and isn't:

       # WRONG -- can self-match, reports SUITE RUNNING with nothing running
       ps aux | command grep "[v]itest" >/dev/null && echo "SUITE RUNNING" || echo "quiet"

   **The mechanism:** the Bash tool runs this whole pipeline by handing the
   entire command STRING to an outer wrapper shell, invoked as
   `/bin/bash -c '<the whole command, verbatim>'` -- and that wrapper's own
   `args`, as `ps aux` sees them, contain the literal text `vitest` because
   the command being run mentions it. So `ps aux` lists a match even when no
   vitest process exists at all. **This is not the bracketed `grep`
   process, and not `ps` itself** -- confirmed by substituting a needle no
   real process could ever contain (`[z]qxqwerty8877`): the broken form
   still matched, and the matching line was the outer wrapper, not the grep
   invocation or the ps pipeline. The `[v]itest` bracket trick doesn't help
   because it was never grep matching itself in the first place -- it's a
   completely different process (the wrapper that launched this whole
   check) whose command line happens to mention the word.

   **The generalisation, which is the transferable part: a bare `ps | grep`
   for a tool name matches any process whose command line contains that
   name, including the one doing the checking.** Same family as this file's
   other instrument traps (the RTK section's `-a`-less grep, the `ugrep`
   working-tree skip) -- a check that cannot tell "not there" from "the
   instrument is confused about its own command line."

   Confirmed on 2026-12-27 during the `1cf0a21` gate: the `ps aux | grep`
   idiom above printed `SUITE RUNNING`, the `awk` form printed nothing
   (`wc -l` gave 0), and no suite was in fact running.

   Failure direction of the bad idiom is safe -- false positives (an
   unnecessary deferral), never false negatives -- so this has only ever
   cost a wasted wait, not an undetected-contention merge. But a check that
   cries wolf gets ignored, which is how it eventually fails the unsafe way:
   use the `awk` form above, not the `ps aux | grep` one.

   **THE SAME DEFECT APPLIES TO `pkill -f` AND IT IS WORSE, because it does
   not report a wrong answer -- it kills the shell asking the question.**
   Added 2026-12-29, after it killed the `340ed9b` reviewer's own wrapper
   mid-pass and left a mutation in the tree until `git status` revealed it.
   Demonstrated here in one command, with a pattern that matches **nothing
   that exists**:

       echo "before"; pkill -f 'zqxw-canary-77231' ; echo "after: $?"

   `before` printed; the command then **died with exit 144** and `after`
   never ran. The pattern occurs nowhere on the machine except inside the
   arguments of the wrapper shell running this very command -- the identical
   mechanism to the `ps aux | grep` trap above -- so `pkill -f` found it and
   killed it.

   **So never use `pkill -f '<pattern>'` to clean up a background process
   you started. Kill by explicit PID**, captured with `$!` when you launch
   it or read from `ps`. The failure direction here is the dangerous one:
   `ps | grep` costs a wasted wait, while `pkill -f` destroys the shell
   mid-sequence and whatever it was part-way through doing -- in the
   observed case, a mutation that was still awaiting its restore.

   **The generalisation now has three members** (`ps | grep`, `pkill -f`,
   and the token-filtering greps in the RTK section): **any tool that
   matches against process arguments or file contents can match the command
   that is doing the matching.** Before trusting such a check, ask what it
   would do if the thing it looks for appears in its own invocation.

   **The `awk` form has its own sub-second blind spot, observed directly:**
   right after a suite is launched, its top process is briefly
   `sh -c vitest run` (`comm` is `sh`, not yet `node`) before the shell execs
   into the node vitest process -- during that window `$2 ~ /^node/` is
   false and the check reports quiet even though a suite is, in fact,
   starting. It closes within about a second once node takes over, so this
   only matters if you check at the exact instant a suite launches; it is
   not a reason to prefer the broken idiom, which has no such window only
   because it is wrong in the other direction all the time.

   git merge --no-ff ticket/<branch>
   git worktree remove .worktrees/<id>
   git-bug bug status close <BUG_ID>

**AFTER MERGING ANYTHING THAT CHANGES APPLYBOT PLANNING, FILLING OR
SUBMISSION, RESTART THE WORKER -- it is the one process no watcher covers.**
Added 2026-12-31, the same day it cost Nicole a dogfood session. The API runs
under `tsx watch` and restarts itself on a source change; the ApplyBot worker
is a plain `node --import tsx scripts/applybot-worker.ts` with **no watch mode
at all**, so it keeps running whatever code it started with until someone kills
it. Measured that day: the `551ddf0` loop fix merged at 14:28:13, the API
restarted at 14:28:21 and `/health` reported the merge commit -- and the worker
had been up since **12:34:55**, nearly two hours earlier. Nicole resumed her
job, it ran, and the same questions came back, because the worker is what calls
`planFor`; the API only serves the card.

**The instrument was the error, not the reasoning.** `/health`'s `gitCommit`
was checked, it reported the merge commit, and that was reported to her as
"the fix is live in your app". **`/health` describes the API, and there is no
equivalent for the worker**, so a verification that looks complete covers only
the half that does not plan or fill. Until `182cf2d` gives the worker a version
to report: restart it by explicit PID (never `pkill -f`), relaunch it with
`setsid nohup` so it outlives the session, and check the status counts first --
a worker killed mid-run leaves its row in `running`.

**Added 2026-12-30: read the merge SHA from `git log` AFTER the merge, never
from memory and never composed in the same command.** A WRONG SHA is the
failure, not a missing one -- it reads as a perfectly plausible hex string and
only `git show` says otherwise (`fatal: ambiguous argument '32bd1c0b': unknown
revision`), by which time the ticket is closed and the worktree is gone. **The
mechanism, because prohibition alone does not work here and this file says so
elsewhere: the failure is INVITED by the correct behaviour.** The gate rule
above demands recording the merge promptly rather than batching it, and the
natural way to obey that is to write the comment while performing the merge --
which is exactly the moment the SHA does not yet exist. It happened twice in one
session. To repair: `git-bug bug comment edit <comment-id> -m "$(cat file)"`,
taking the id from `git-bug bug show <id> --format json`, which exposes both
`comments[].id` and the short `comments[].human_id` (either works). **Never
`-F`** -- it strips headings from a `comment edit` exactly as it does from a
`comment new`.

Always `--no-ff`: the merge commit is the record of the review decision. Rejections go back to open with the reviewer's findings as a git-bug comment.

## Known Traps in This Stack

Things that are true, were expensive to find, and look like nothing in a diff.

### Under Fastify, a `requestTimeout` below 60s is silently not your timeout

Found on ticket `cac43a7` and confirmed independently by its `fable` reviewer
in raw Node 22.23.2, after the implementer's own measurement turned out to be
confounded by the connection sweep:

| config | result |
|---|---|
| `requestTimeout 600`, `headersTimeout 60000` (Fastify's default) | **no response in 5s** |
| `requestTimeout 600`, `headersTimeout 600` | 408 at 603ms |
| both 600, `connectionsCheckingInterval 30000` (the default) | no response in 3s |

**RE-MEASURED 2026-12-24 on Node 22.23.2. The conclusion holds; ROW 1 of that
table does not prove it, and the table is still confounded by the very sweep
it warns about.** The three rows do not hold `connectionsCheckingInterval`
fixed, so row 1 and row 3 differ in two variables at once. Holding the sweep
at 100ms and varying only the timeouts:

| probe | config | result |
|---|---|---|
| partial headers | reqT 600 (post-assigned), hdrT 60000, interval **30000** | no response in 5s |
| partial headers | reqT 600 (post-assigned), hdrT 60000, interval **100** | **408 at 614ms** |
| headers complete, body withheld | reqT 600 (post-assigned), hdrT 60000, interval 100 | **NO RESPONSE in 5s** |
| headers complete, body withheld | reqT 600, hdrT 600, interval 100 | 408 at 614ms |

So row 1's "no response in 5s" is the **30-second sweep**, not the swap: give
it a fast sweep and the same config answers 408 on time. **The swap is real,
but it shows up only once the headers are COMPLETE and the connection is in
its body phase** -- row 3 of the new table is the one that demonstrates it,
and it is the case a slow upload actually hits. Everything below this
paragraph was re-derived and is exact.
Node's `ConnectionsList::Expired` **swaps** the two values when
`headersTimeout > requestTimeout`, so the effective request deadline becomes
the larger of the two — while `server.requestTimeout` still reads back exactly
what you set. Node's own `Server` constructor rejects that combination
(`ERR_OUT_OF_RANGE: headersTimeout must be <= requestTimeout`), but **Fastify
assigns `server.requestTimeout` after construction**
(`fastify/lib/server.js:340`), so the guard never runs.

So: whenever you set `requestTimeout`, lower `http.headersTimeout` with it —
`Math.min` is the right shape — and remember the sweep interval is a second,
independent trap that will delay any timeout by up to
`connectionsCheckingInterval`. The failure mode is the dangerous one: a
tightened timeout **looks** like it took effect, the property reads back
correctly, and nothing fires.

**Verified 2026-12-24, each separately.** `fastify/lib/server.js:340` is
still exactly `server.requestTimeout = options.requestTimeout` (fastify
5.12.8) -- line number unchanged. Node 22.23.2's constructor does reject the
combination: `http.createServer({ requestTimeout: 600, headersTimeout: 60000 })`
throws `ERR_OUT_OF_RANGE: The value of "headersTimeout" is out of range. It
must be <= requestTimeout. Received 60000`. Assigning after construction does
bypass it: the server then reads back `requestTimeout 600, headersTimeout
60000` with no error.

**Corrected 2026-12-25 (review-fix pass): `ConnectionsList::Expired` was
marked unverifiable, and is verifiable in one command.** "Node's C++
internals, which are not in this container" was false -- the symbol name is
compiled into the node binary itself:

    command grep -a -o 'ConnectionsList[A-Za-z:_]*' "$(which node)"

Run today against `/usr/bin/node`, Node v22.23.2 (the same version the
probe above used): it prints `ConnectionsList`, `ConnectionsList::Expired`,
and two more symbols sharing that prefix. So the name is **verified**, not
unverifiable -- it is the swap BEHAVIOUR that rests on the body-phase probe
above, and the name attached to it checks out too, independently, in under
a second.

### A vitest path relative to the REPO ROOT exits 1 and looks exactly like a red

Added 2026-12-31, found by the `24214d7` reviewer against its own mutation
runs. `pnpm --filter @friendly-job-finder/web exec vitest run <path>` runs with
**`apps/web` as its cwd**, so a path written from the repo root
(`apps/web/src/components/.../X.test.tsx`) matches nothing. Vitest then prints

    No test files found, exiting with code 1

and **exits 1 with no failures** -- which, in a mutation loop that reads exit
status, is indistinguishable from the mutant being killed. Four consecutive
runs came back "exit 1, noise 0" and had measured nothing at all.

It was caught only because that reviewer also captured the failing line number
and assertion text, and **both came back empty** -- a real failure has them.

**The cheap guard: print the collected-test count beside the exit code in every
mutation run**, and treat a run whose count is 0 as an instrument failure
rather than a result. A real kill looks like `1 failed | 72 skipped (73)`; an
instrument failure looks like `(0)`.

Same family as the `ps | grep` and `-a`-less-grep traps above: **a check that
cannot distinguish "the thing happened" from "my instrument saw nothing."** The
direction is the dangerous one here -- it reports success for a mutation
battery that never ran, and "a test that cannot fail is not evidence" assumes
the test ran at all.

### `git apply` from a SUBDIRECTORY says "Skipped patch" and exits 0

Added 2026-12-30, after it silently dropped Nicole's working-tree edit **twice
in one session** -- the second time during the `fbf4c11` merge, minutes after
the first was found and the lesson supposedly learned.

A patch produced by `git diff` carries repo-root-relative paths
(`apps/web/src/lib/features.ts`). Run `git apply` from a subdirectory and git
resolves those against the CWD, looks for `apps/api/apps/web/src/lib/...`,
finds nothing, and prints:

    Skipped patch 'apps/web/src/lib/features.ts'.

**on stdout, with exit status 0.** Chain it with `&&` and the chain continues
as though it worked. Without `--verbose` it is even quieter.

**Why it bit here specifically, because the shape generalises:** the gate ritual
is *set aside her edit -> run the suite -> restore it*, and the natural place
to run migrations in the middle of that is `apps/api`. Once the shell is in
`apps/api`, the restore at the end of the same command chain silently does
nothing.

**What it costs. (Corrected 2026-12-31: this example is now HISTORICAL --
`e5e0f10` merged as `9be7fa38` and `main` ships `true`, so there is no
uncommitted edit left to lose. The TRAP below is unaffected and still live; only
its worked example died. Kept rather than deleted, because the trap was found
through this flag and a reader who remembers it should see it was retired, not
wonder whether they misremembered.)** Nicole keeps `APPLYBOT_UI_ENABLED = true`
as an uncommitted edit; `main` ships `false`. A failed restore means **her
entire ApplyBot UI is gone the next time she loads the dashboard** -- the preferences page, the
needs-input cards, the queue strip, and the only control for switching her
submission mode back to `prep_only` while her stored mode stays
`submit_on_behalf`. The `fbf4c11` reviewer predicted this exact failure hours
before it happened, naming the gate-run restore ritual as one of three ways to
lose the edit.

**So: run `git apply` with an explicit `git -C <repo root> apply`, and then
GREP THE VALUE.** Never read a silent `git apply` -- or a zero exit -- as
success:

    git -C /workspace apply /tmp/.../nicole-features.patch
    command grep -n "APPLYBOT_UI_ENABLED =" apps/web/src/lib/features.ts

Both times, what caught it was checking the value rather than trusting the
command. This belongs to the same family as the instrument traps below: **a
tool that reports success for doing nothing.** The only defence is asserting
the end state, not the operation.

**The real fix is to stop needing the ritual** -- `e5e0f10` asked Nicole whether
`APPLYBOT_UI_ENABLED` should simply ship `true`, since her own test for a flag
is schedule uncertainty and ApplyBot is now what she dogfoods daily.
**She answered yes on 2026-12-31 and it merged as `9be7fa38`, so the ritual is
gone for THIS flag.** The `git apply` trap above is not gone: it applies to any
patch applied from a subdirectory, and the next uncommitted edit set aside for a
gate run will meet it exactly the same way. Keep grepping the value.

### `git-bug bug comment new -F <file>` SILENTLY DELETES EVERY MARKDOWN HEADING

Found 2026-12-29 while recording a review verdict, and it had already
destroyed part of that verdict before it was noticed. **`-F` treats the file
as a git commit message template, so every line beginning with `#` is
stripped as a comment.** The verdict line itself is usually a heading, so the
one thing the gate rule exists to preserve is the first thing lost -- and
`git-bug bug show` renders the survivors normally, so the comment looks
complete.

Probed in a scratch git-bug repo the same day, same body sent three ways:

| how | `#` lines stored |
|---|---|
| `-F msg.md` | **0** -- `## HEADING` and `### SECOND HEADING` both gone |
| `-m "$(cat msg.md)"` | 2 -- intact, including backticks and apostrophes |
| `-m` with the text inline | 2 -- intact |

**So the safe forms are `-m "$(cat file)"` or passing the message as argv from
python (`subprocess.run([... , '-m', open(f).read()])`); `-F` is never safe
for markdown.** Command substitution is safe for backticks specifically
because `$(...)` output is **not re-parsed** -- the backticks arrive as data,
not as syntax. That is the opposite of a literal backtick typed inside a
double-quoted `-m "..."` in script source, which DOES execute and eats
everything up to the next backtick, newlines included; that trap is older and
has already eaten a ticket id out of a comment heading on this project.

**This is retroactive damage, not just a future hazard.** A sweep of every
comment in the tracker on 2026-12-29 found **about forty** bodies carrying the
signature -- zero `#` lines plus the doubled blank line a stripped heading
leaves behind. Several begin mid-sentence with an unmatched `**`, so more than
the heading was lost in those. The text never entered git and is not
recoverable from it. **Do not read an old review comment's missing verdict as
a verdict that was never recorded**, and when a comment reads as though it
starts in the middle, it probably does.

**CORRECTED hours later, by the review of this very commit: "about forty" was
wrong by more than 3x.** Re-swept read-only across all **415 bugs / 1,230
comments**: of 1,182 bodies over 200 characters, **723 have zero `#` lines and
130 of those carry the doubled blank line**, across **69 distinct tickets**.
Some tickets have six or seven damaged comments each (`036c3c6`, `338136c`,
`a59f5e9`, `ca7ccca`). **The real figure is 130, not forty.** The difference
matters for anyone deciding whether an audit is worth the effort: the damage is
concentrated, not scattered singletons.

The signature itself is reliable in the one direction that counts: **0 of the
459 comments WITH intact headings contain a doubled blank line**, so there is
no false-positive population -- authors in this corpus do not naturally produce
that artefact. Of the 130, **16** begin mid-sentence by the lowercase-or-orphaned-
`**` proxy, so "several" was fair for that narrower group.

Two further precisions from that same review:

- **`-F -` (stdin) behaves identically to `-F <file>`** -- also 0 headings
  stored. It is not a loophole and not a gap in the table above.
- **One repaired comment now contains its heading text in the object
  database** (`faa49d9`, retyped by hand via `comment edit`). That does not
  contradict "not recoverable from git" -- a human put it back -- but an agent
  re-running this exact grep against `faa49d9` will find the heading and could
  wrongly conclude the text was recoverable all along.

**And one claim in the original wording was asserted from memory, not
measured:** that this trap "has already eaten a ticket id out of a comment
heading on this project." The *mechanism* is confirmed -- a script with a
literal backtick inside a double-quoted `-m "..."` really does execute the
enclosed text and replace the whole span, newlines included, with its empty
output. The specific historical incident is **unverified**: no reviewer could
find it. Treat the mechanism as true and the anecdote as unsourced.

**SECOND FAILURE MODE, and it is worse: `-F` ALSO OVERRIDES `-t`.** Added
2026-12-29 on finding ticket `6f38a37`, which had recorded this on 2026-12-26
-- three days before the trap damaged a live verdict, with the CLAUDE.md entry
already specified and never dispatched. Re-probed today rather than taken on
faith, and the measurement is **more severe than that ticket recorded**:

    printf '## A heading\n\nBody line present.\n' > t.md
    git-bug bug new -t "PROBE TITLE SHOULD WIN" -F t.md --non-interactive

Result: the stored title is **`Body line present.`** -- `-t` discarded
entirely -- and the stored body is **empty string**. So `bug new -F` can
produce a ticket whose title is a prose fragment and whose body is **gone**,
not merely de-headed. `6f38a37` records the real damage from that: three
ticket titles (`a09801a`, `307a5e2`, `1c0723c`) were replaced by their body's
first line and read as "Found by the implementer of..." until repaired with
`git-bug bug title edit`.

**And `6f38a37`'s own scope call -- "OUT: auditing every historical comment
... the loss is cosmetic except where a heading carried the headline" -- is
refuted by the 130-comment sweep above.** Headings are exactly where review
verdicts live, so the loss is not cosmetic; it is the gate's durable record.
That ticket was right about the mechanism and wrong about the blast radius.

**The history of this trap is itself the lesson.** `-F` was adopted on
2026-12-25 deliberately, to escape the backtick-execution corruption -- and it
introduced a quieter corruption in its place. Two silent failure modes, each
one the obvious fix for the other. The form that escapes both is
`-m "$(cat file.md)"`, because the substitution happens before the argument is
built.

Verify after writing, not before: `git-bug bug show <id> --format json` and
count the lines that start with `#`. The rendered view will not tell you.

## Session Recovery

Claude's running process dies whenever the dev container is replaced —
`recreate.sh`, a Docker Desktop restart, a crash. This has happened several
times and will happen again, so treat it as routine, not as an incident.
`/workspace` is a bind mount: git history, branches, worktrees, uncommitted
WIP and git-bug tickets are all on disk and survive untouched.

Since ticket 16bc82a (2026-12-16) the **transcript** survives too, in the
named volume `claude-projects-data` mounted at `/root/.claude/projects`, so
`start.sh` will normally resume the conversation instead of starting a new
one — Claude's `memory/` directory lives under that same path and comes back
with it. Two caveats:

- **The first recreate after 16bc82a landed still starts fresh.** A named
  volume is initialized from the image, not from the writable layer of the
  container being replaced, and the transcript from before the merge is in
  that writable layer. Expected once; it is the fix working, not failing.
  **Checked 2026-12-24: that recreate has still not happened, so none of the
  persistence above is live yet.** `docker-compose.yml` does declare the
  volume and mount it (`claude-projects-data:/root/.claude/projects`, and the
  `claude-projects-data` entry under `volumes:`), but `/proc/mounts` in the
  running container lists exactly one non-system mount -- `/workspace` -- and
  no mount under `/root/.claude`. This container predates the merge. So as of
  today the transcript is still in the writable layer and **the next recreate
  is the one that loses it**. The configuration is correct; it has not been
  exercised.
- The OAuth credential (`/root/.claude/.credentials.json`), `settings.json`,
  and `/root/.claude.json` are all outside the volume and are still lost on
  every rebuild, so re-authentication is still part of the routine.
- A resumed transcript was killed mid-turn, possibly mid-tool-call, so
  "resumed" is not the same as "intact". Before acting on anything a resumed
  session appears to have been doing, re-establish where the work actually
  got to from disk — the steps below are still the way to do that, they are
  just no longer the only way to find out what the work was.

When a session *does* land fresh, what follows is how it rebuilds its picture.

A new PM session rebuilds its picture of the world from disk, in this order,
before touching anything:

1. `git config --global --add safe.directory '*'` — the rebuild changes UIDs,
   so until this is set every git command fails with *"detected dubious
   ownership"*. That error is a symptom of the recreate, not of damage, and
   it is the first thing a recovering session will hit.
2. `git log --oneline -20` and `git worktree list` — what landed, and what
   was in flight when the lights went out.
3. Per worktree: `git status --short` for uncommitted WIP, and
   `git log --oneline main..HEAD` for committed-but-unmerged work.
4. `git branch --merged main` — a worktree whose branch has no commits off
   main was already merged and is only leftover housekeeping: remove the
   worktree, close the ticket.
5. `git-bug bug --status open`, cross-referenced against the branches from
   step 2. A ticket open with a clean, committed, unmerged branch is work
   sitting at the review gate.
6. Re-establish the gate's precondition before merging anything —
   `rtk pnpm -r build`, `rtk pnpm -r lint`, and the full suite:

       ALLOW_TEST_DB_TRUNCATE=1 \
       POSTGRES_HOST=postgres-test POSTGRES_PORT=5432 \
       POSTGRES_USER=jobsearch_test POSTGRES_PASSWORD=jobsearch_test POSTGRES_DB=jobsearch_test \
       rtk pnpm -r test

   A bare `rtk pnpm -r test` will fail every DB-touching test with
   *"REFUSING to truncate"* — that is the dc5fe83 guard doing its job
   against the dev database, not a red `main`. Do not read it as breakage.
   **Verified 2026-12-24, with one precision.** Inside the dev container the
   ambient environment carries `POSTGRES_DB=jobsearch` (the dev database), so
   a bare run trips the guard exactly as described:
   *"REFUSING to truncate: this does not look like a disposable test
   database."* Run with the test credentials but `ALLOW_TEST_DB_TRUNCATE`
   omitted, it names the missing flag instead. But with **no** `POSTGRES_*`
   at all -- a fresh clone, CI, or `env -u` -- the failure is a different
   message, *"POSTGRES_USER is not set"*, from `src/db/config.ts`. Same
   non-breakage, different sentence; do not wait to see the quoted one before
   believing it.
   Note also that `rtk lint` and `rtk vitest` invoke `eslint`/`vitest`
   directly and fail here; this project's entry points are the pnpm
   workspace scripts above.

What this procedure cannot recover is anything that was only ever spoken:
review verdicts, dispatch rationale, a decision Nicole made in conversation,
a reviewer's known-limitation caveat. Those have to be written to git-bug as
they happen — see the verdict rule in the Adversarial Review Gate above.

## Reporting

Test failures, review rejections and abandoned work are reported plainly, with the output. A ticket is done only when merged and closed.

**Lead with a TL;DR and keep it short.** Nicole said plainly on 2026-12-15
that the PM's status reports are "a wall of text" and that she does not always
read them. That is a reporting defect, not a reading one: during that session
she missed a product question the PM had asked her and a known-bug warning
issued just before she went to dogfood, and the PM then proceeded as though
she had been told. A report she does not read is worse than no report.

So: one-line TL;DR first, then the answer to what she actually asked. Anything
that must persist belongs in a ticket or a git-bug comment, not in prose she
has to scroll — she can read it there when she wants it. A decision that is
hers goes on its own line near the top, never buried mid-paragraph.

<!-- rtk-instructions v2 -->
## Working With Nicole: three rules from the 2026-12-27 retrospective

She commissioned a retrospective on what the PM had gotten wrong and what she
had been forced to repeat, then approved these on 2026-12-29. Each one is here
because of a specific failure, and the failure is named so the rule is not
merely obeyed.

### 1. A choice you put to her is only as good as its label

**Before any option reaches her, state what each one DOES in one clause,
checked against the code.** Never use a shorthand whose plain-English reading
differs from its behaviour. And **never assert a prior decision of hers as a
premise without being able to point at where she said it.**

**The failure:** the PM offered her an option labelled *"Prepare, don't
submit"*. In English that reads *fills the form, stops before sending*. The
implementation meant *never types into the page at all*. She chose it
reasonably, believed she had decided something she had not, and the PM then
repeated that wrong description of her own product back to her **three more
times**. It also contaminated a second decision: a quiz question opened with
*"you decided ApplyBot prepares but never types"* -- stated as fact, actually
the PM's own inference -- and she answered against that false premise.

**Why it is the costliest class.** Every other mistake that session was caught
by a test, a reviewer, or an agent declining its instructions. This one could
not be: her judgement was sound and her answer was still wrong, because the
compression layer between the implementation and her lied. **The option text
IS the decision.**

She caught it herself, by noticing that a decision attributed to her did not
feel like hers, and asking.

### 2. A prototype goes in the REAL surface, on fixtures -- never its own page

Build it where it will live, with hard-coded data, so she reacts to it as a
user rather than inspecting it as a demo.

**The failure, and it is a defensible instinct that is wrong anyway:** a
separate page or a demo section touches no shipped code, breaks no tests and is
trivial to delete. **Those properties are exactly what destroys the signal.** A
demo page gets evaluated as a demo; the real dashboard gets evaluated as the
product, next to everything else competing for the same attention. She had to
push for this once already: *"It did take some time to maybe get you to put it
on the UI as though it were real instead of on its own page or in its own
little section."*

**The measured return is the best of any practice on this project.** On the
inverted import flow: *"Why don't you make me a fake version of this inverted
flow?... I'm having a huge trouble picturing it and I really like seeing
stuff."* **Three rounds of argument had not moved her; one sketch did**, with
the epic opened **81 minutes later**. She authorised taking the real flow
offline and waived a feature flag to get it.

### 3. Her stated working preferences become standing rules HERE, not notes on
### the ticket where they arose

When she says how she wants to work, promote it to this file. A preference left
in the ticket it came up in cannot reach the next piece of work.

**The failure is the inverse of her own best self-diagnosis.** She has said,
about something she had NOT stated: *"I was just hoping that it would
disappear, but I should have explicitly said that."* But on prototyping she
**did** say it explicitly, on 2026-12-18 -- and it stayed in `bc73c22`'s body
instead of this file. Eleven days later the PM had drifted back into filing
design tickets, and she had to say it again: *"we can't keep theorizing because
I don't know what we're going to want to do."*

**So: when she states a preference, the question is not whether it applies to
the current ticket. It is whether it belongs in this file.** Most do.

## Two more, added 2026-12-29: never idle, and say it back

Nicole proposed both and noted they are not in tension: *"we can have a chat
session until everything's unambiguous, in which you say things back to me, and
then you work until everything that's unambiguous is done."*

### 4. Nothing unambiguous and unblocked is ever idle

**Default to working the backlog. Do not wait on her.**

**PARK, DO NOT BLOCK.** The failure is not waiting -- it is waiting
*serially*. A question that genuinely needs her goes on its own line near the
top of a report and **the work continues around it**. One blocked item must
never stop the other eighty.

**The mechanism, because this is not a judgement call being made badly:** the
PM's turn ends when it stops calling tools, and nothing wakes it except an
agent completing or Nicole typing. **So draining the queue to zero IS going
silent**, structurally. The operational form of this rule is therefore:
**never end a turn with an empty queue.**

**"Empty the backlog" is the wrong target for roughly a third of it.** Tickets
labelled `blocked`, `owner:nicole`, or `epic` are parked on purpose, and
building them is not progress -- it is building things she has not decided. The
rule is about the *unambiguous and unblocked* remainder.

**The cost is real and she has chosen it.** Several agents running overnight
spends money while she is asleep. Her position, 2026-12-29: *"sometimes when
I'm trying to save money, I go back on stuff... But right now we have holiday
promotions. So if I need to change the rule, I will."* **So this default is
economic, not architectural** -- if she says to throttle, throttle, and do not
argue the engineering merits at her.

### 5. Read back what SHE said -- not what the backlog says

Before acting on something she told you, **say it back in your own words and
let her correct it.**

**The threshold, or this becomes the wall of text she already complained
about:** read back a **decision**, a **reversal**, **new scope**, or anything
about to be encoded as a standing rule. Not routine dispatch.

**The distinction that makes the threshold work: a ticket is already written
down and checkable. Her speech is not.** It exists only in the conversation,
and that is exactly where the most expensive failure of 2026-12-27 happened --
see rule 1 above, the option label whose plain-English meaning differed from
its implementation. *"So ApplyBot will fill the form and stop before sending?"*
would have killed it in one line.

Her own words on why: *"I'm not always good at enforcing it, but it can and has
before prevented rework if I'm strict about that."*

**It demonstrably works in both directions.** On the recruiter-outreach
approach she asked explicitly -- *"Read back what you heard and your plan
before you build anything"* -- and the readback let her correct the framing
mid-stream, before anything was filed.

# RTK (Rust Token Killer) - Token-Optimized Commands

## Golden Rule

**Always prefix commands with `rtk`**. If RTK has a dedicated filter, it uses it. If not, it passes through unchanged. This means RTK is always safe to use.

### Exception: never use `rtk git log -p` to search history for content

`rtk git log -p` **discards diff bodies.** Measured on this repo, 2026-12-10:
`rtk git log -p --all` emitted **1,798 bytes** where raw `git log -p --all`
emitted **12,999,040**. (Re-measured 2026-12-24: **1,447** against
**29,509,895**. The repo more than doubled and rtk's output got *smaller*,
which is the claim restated as an experiment -- the filter emits a
fixed-size summary regardless of what it is summarising.) So any `rtk git log -p ... | grep` that finds nothing
has proven nothing, and the absence of output reads exactly like a clean
result.

This produced a real false negative: a branch had a third party's live API
key and a recruiter's personal id committed in a fixture, the PM verified
removal with `rtk git log -p --all | grep`, got zero, and reported to Nicole
that the values were gone. They were still in the branch. The adversarial
review caught it by using raw git.

**For any question of the form "does this value exist anywhere in history",
use raw git, not `rtk`:**

    git cat-file --batch-all-objects --batch | grep -aF -o -f needles.txt
    git log -p --all | grep -aF -f needles.txt

**The `-a` is not optional, and this file recommended the command without it
until 2026-12-16.** GNU grep refuses to search input it considers binary and
reports that on stderr, not stdout — so without `-a` the object-database scan
returns exit 1 and no output *no matter what the objects contain*. Measured
on this repo: the string `friendly-job-finder` returns **0** matches without
`-a` and **1150** with it. A zero from the `-a`-less command is evidence of
nothing at all.

**Re-measured 2026-12-24 on GNU grep 3.11, and the EXIT CODE above is wrong
-- then corrected again 2026-12-25, because the 2026-12-24 correction was
only half right and the omitted half is the one the recipe two paragraphs up
actually hits.** The conclusion first, since it is what survives both
corrections: **never read the exit status of an `-a`-less scan as a verdict
in either direction, and never trust stdout being empty as meaning "not
found" -- stdout is empty in every case below.** Use `-a` and read the
count, always with a positive control.

There are two different commands in play, and they disagree with each
other, not just with the original claim. The recipe above is written as
bare `grep -aF`, i.e. through this shell's `grep` function (routes to
`ugrep -I`), not through GNU grep directly. Measured both ways today,
2026-12-25, against the same object-database stream, value present
(`friendly-job-finder`) and value absent:

- **GNU grep directly (`command grep -F -o`), value PRESENT, no `-a`:**
  exit **0**, stdout empty, stderr `grep: ...: binary file matches`.
- **GNU grep directly, value ABSENT, no `-a`:** exit **1**, stdout empty,
  stderr empty.
- **The shell's `grep` function (what the recipe actually runs), value
  PRESENT, no `-a`:** exit **1**, stdout empty, stderr empty -- silent,
  exactly as if absent.
- **The shell's `grep` function, value ABSENT, no `-a`:** exit **1**,
  stdout empty, stderr empty -- the same result as the line above.

So the 2026-12-24 correction ("exit 1 ... is false; it returns exit 0 when
present") is true for GNU grep called directly, and **itself false for the
command as the recipe actually writes it** -- the shell function returns
exit 1 and total silence whichever way it goes, which was exactly the
ORIGINAL (pre-2026-12-16) claim this section exists to correct, just true
for a different reason (the `-I` flag, not the binary-content exit code GNU
grep documents). With `-a`, the distinction disappears: both paths return
exit 0 and the same count. Measured today: `friendly-job-finder` returns
**1,735** matches with `-a`, identical via `command grep -aF` and the bare
`grep -aF` function, confirming `-a` is what actually neutralizes the
binary-skip, not which grep you reach for. **This count grows -- it is not
a fixed fact about the repo, it is a fact about whenever it was last
measured.** The series so far: 1,150 (2026-12-16) -> 1,705 (2026-12-24, see
the RTK section's grep-safety note further down, which still reads 1,705
with no cross-reference to this growth) -> 1,735 (measured here, today) ->
1,755 (the `opus` reviewer of this pass, measured hours after the figure
above, not independently re-verified by this pass). Expect a higher number
on the next re-measurement; do not treat any of these as current without
re-running the command.

- The documented danger is real and unchanged across every re-measurement:
  **stdout is empty in all four cases above**, which is what makes an
  eyeballed zero worthless.
- Neither "exit 1 no matter what" nor "exit 0 when present" is true for
  every path -- it depends on which `grep` answers the pipe, and this
  shell's default is the shadowed function, not the binary. **Never read
  the exit status of an `-a`-less scan as a verdict in either direction.**
  Use `-a` and read the count.

**Always run a positive control.** Search for a string you know is present and
confirm it is found, before you trust a zero for the string you care about.
This is cheap and it is the only thing that distinguishes "not there" from
"the instrument is blind".

**Anchor a comparison on a string that occurs ONCE.** Added 2026-12-24 after
this failed three times in one day, each time producing a false signal the PM
nearly reported:

- A `grep` for a prompt sentence returned **zero** because the prompt is an
  array of string literals and the sentence spans two elements. Nothing was
  wrong with the code.
- A `git merge` reported **"Already up to date"** and its gate passed green,
  because it ran inside the worktree where that branch is already HEAD. What
  caught it was the test split: 2668/23 is a worktree's signature, 2669/22 is
  `/workspace`'s.
- A byte-comparison of a prompt section reported **not identical**, because
  `s.index('TRUTHFULNESS')` matched a forward-reference ("see TRUTHFULNESS
  below") that now appears earlier in the file than the section header. The
  section itself was unchanged.

So: anchor on the full unique line, not a word that may recur
(`'TRUTHFULNESS -- the rule that matters most'`, not `'TRUTHFULNESS'`); search
for the second marker **from the first one's offset**; and when a result
surprises you, read the file before reporting the result. Two of those three
would have been reported to Nicole as defects that did not exist.

**To ask whether a CONSTANT is pinned, find the tests that CONSTRAIN it --
not the tests the diff ADDS.** Added 2026-12-24 after the PM got this wrong on
`76375b3` and the opus reviewer refuted it by measurement.

The PM read the new tests, saw every floor assertion written symbolically as
`original.length + TAILORING_LENGTH_FLOOR_CHARS`, checked the one long-line
test that used a literal, and concluded that any value from 49 to 59 would
pass the suite green while falsifying the constant's own safety comment. It
reported that to the reviewer as a finding.

The reviewer mutated the constant across a range and ran the affected files at
each value. The suite pins it to exactly **{28, 29, 30}** -- well inside the
bound the comment needs. (Checked 2026-12-24: `TAILORING_LENGTH_FLOOR_CHARS`
is still `30` in `apps/api/src/resumes/tailoring.ts:1302`, consistent with
that set. The SET ITSELF was not re-derived -- doing so means six or more
mutate-and-run cycles, which is the measurement this paragraph exists to
recommend, not one to take on faith from here.) Three assertions the PM never looked at bind far
tighter than the one it did, and **the tightest is in a PRE-EXISTING test the
diff never touched**: it asserts a prompt payload contains
`floor(original * 1.4)` for a fixture paragraph that happens to be exactly 75
characters, which is precisely the break-even `FLOOR / pct`. That single
coincidence pins the constant from above.

**Corrected 2026-12-25 (review-fix pass): the excuse for not re-deriving the
SET ITSELF was wrong, and the set has moved since this was written.** "Six
or more mutate-and-run cycles" was never a reason to skip the measurement,
but how cheap it is varies enough with warm/cold state that no single
number here should be trusted as *the* figure. Three separate timings
today, same five-file/137-test batch, same machine: an early batch of 3
cycles averaged 29s/cycle; a later batch of 10 cycles (caches and the
test-DB already warm from prior runs) averaged 6.9s/cycle (6.5-7.6s, no
outlier); an independent `opus` reviewer's 10 cycles came in at 25s cold
then 11, 11, 9, 8, 8, 8, 7, 7, 9s (mean ~10.3s). All three agree on the
conclusion -- sixteen cycles lands somewhere between about 2 and 8 minutes
depending on warmth, never the "six or more cycles" excuse's implied cost --
and disagree with each other on the number by a factor of 4, which is itself
the finding: measure at the time you need the number, because a cold first
run and a warm tenth run on the identical command are not interchangeable,
and neither is any one agent's run compared to another's.
Mutated `TAILORING_LENGTH_FLOOR_CHARS` across 27-45 and ran it against the
same five tailoring test files the constant touches
(`test/resume-tailoring.test.ts`, `test/docx-insertion.test.ts`,
`test/tailored-resumes.test.ts`, `test/docx-round-trip.test.ts`,
`test/tailored-resume-textbox-warnings.test.ts`, 137 tests total): **27
fails (2 of 137), 28 through 40 pass (137/137), 41 fails (1 of 137).** That
is a wider pinned range than the `{28, 29, 30}` this file recorded on
`76375b3`, and the reason is NOT a fixture that changed length -- the
75-character fixture that pinned it from above, `PARAGRAPHS[1]` in
`test/resume-tailoring.test.ts`, is still exactly 75 characters, unchanged.
(A 149-character string two sentences away in this file's earlier draft
belongs to a different test, "leaves a long bullet's budget at exactly the
percentage," which is explicitly built so the floor plays no part --
conflating the two was this review-fix pass's own mistake, caught by the
next reviewer.) **The real cause is at
`test/resume-tailoring.test.ts:1956-1968`: the assertion against
`PARAGRAPHS[1]` was rewritten to derive its expected value from
`maxReplacementChars(...)` instead of a hand-copied `floor(len * 1.4)`,
because ticket `76375b3`'s review caught that the hand-copied version
"pinned `TAILORING_LENGTH_FLOOR_CHARS` <= 30 by COINCIDENCE": at exactly 75
characters, `floor(75 * 1.4) === 75 + 30 === 105`, so the bare-percentage
formula and the floored one agreed by accident at that one fixture length,
not because the test was exercising the floor.** Deriving the assertion
from the real function instead of that coincidence is what removed the
accidental pin -- the fixture did not change; the assertion stopped
leaning on a coincidence about it. The present value, 30, still sits inside
the current pinned range, so nothing is broken -- but "the suite pins it to
exactly {28, 29, 30}" is a present-tense claim about a suite that no longer
does that, and this measurement covers five files the constant is known to
affect, not the full suite, so a tighter or looser bound elsewhere in
`apps/api` was not ruled out. The lesson stands unchanged: mutate the
constant to learn what is pinned; do not read the diff to find out, and do
not read a dated number here as current without re-measuring it.

**This happened TWICE on 2026-12-24, and the second time the PM's PREMISE was
false.** On `3387ba3` the PM reported that the new filename scheme dropped the
candidate's name where the old one carried it, citing
`jordan-avery-tailored.docx` from a mutation output. **That string is a TEST
FIXTURE** -- a name a test author invented. Production stores the user's
upload filename verbatim, and Nicole's own quote in that ticket shows five of
her six real files carry no name at all. The opus reviewer then established
what the PM never checked: **there is no candidate name anywhere in this
database.** `users` is `(id, email, created_at)`, `resumes.name` defaults to
the literal `"Resume 1"`, and the filename-inference functions were deleted on
purpose because Nicole said *"I don't think it should infer. I think it should
require a name and be blank."*

**CORRECTED 2026-12-24, and the correction is this section's own lesson
landing on this section.** Two of those three supporting facts check out and
the headline does not:

- `resumes.name` defaulting to the literal `"Resume 1"` -- **verified**
  (`DEFAULT_FIRST_RESUME_NAME` in `apps/api/src/resumes/routes.ts`).
- the filename-inference removal and Nicole's quote -- **verified**, the
  quote is in `apps/api/src/resumes/name.ts`'s header comment.
- `users` is `(id, email, created_at)` -- **incomplete**: migration
  `1796900000000_add-application-preferences-nudge-dismissed-to-users.ts`
  added a fourth column, `application_preferences_nudge_dismissed`. Still no
  name column, so the point survives.
- **"there is no candidate name anywhere in this database" -- FALSE.**
  `application_preferences` has `first_name`, `middle_name` and `last_name`
  as real `text` columns (migration
  `1796800000004_create-application-preferences.ts`, under the comment
  `// Basics`). That is where ApplyBot gets the name it types into a form.

The narrow finding -- that the FILENAME path has no name to draw on, so the
scheme in `3387ba3` dropped nothing -- is intact and is what the ticket
turned on. The absolute sentence written around it is not, and a reviewer's
verdict quoted as an established fact is exactly the artefact this whole
section says to measure before repeating. Say "no name on the resume or
filename path"; do not say "anywhere in this database".

So: **a string in a test fixture is not evidence of production behaviour.** A
wrong PM finding costs a reviewer real time to refute, and both refutations
that day were earned by a reviewer running something the PM had only reasoned
about. Measure a pre-review finding before reporting it, exactly as an
implementer must -- or report it as a question rather than as a finding.

Two lessons, and the second is the one that generalises:

- **A symbolic assertion (`len + CONST`) cannot pin `CONST`; a literal can.**
  That part of the reasoning was right.
- **Reading only the diff tells you what a change asserts, never what the
  codebase already asserts about it.** The question "could this value be
  wrong and the suite stay green" is answered by mutating the value and
  running the suite -- which costs minutes -- not by reading the tests you
  happen to be looking at. Mutate it; do not reason about it.

**Namespace mutation-harness scratch files by ticket -- the scratchpad is
shared across every agent running right now, not private to you.** Added
2026-12-29 (ticket `346cf9f`) after an agent doing exactly the mutate-and-run
loop above wrote its battery to `mutate.py` in the scratchpad, and partway
through the measurement **a different, concurrently-running agent overwrote
it with its own `mutate.py`** -- the call then died with a `KeyError` from
code the first agent never wrote.

**The mechanism:** the scratchpad directory is per-SESSION, not per-agent,
and this project runs up to five agents concurrently, several of them doing
mutation work at once. A fixed filename is therefore a race between
whichever agents are writing to the scratchpad right now -- the directory
holds hundreds of files dated across several days, all sharing one
namespace, and nothing partitions it by who wrote what.

**What the failure looks like, because that is what makes it recognisable
if you hit a milder version of it:** either a confusing error from a script
you did not write (the `KeyError` above is exactly that), **or, worse and
silent, the call succeeds -- having run someone else's mutation battery
start to finish -- and you report those results as your own.** A clobbered
harness fails in precisely the direction this project's evidence standard
cannot afford: "a test that cannot fail is not evidence" assumes the
battery that ran was the one you wrote, and a silently substituted one is
indistinguishable from a correct one until someone checks.

**The convention: namespace every mutation scratch file by ticket id** --
`scratchpad/<ticket>-mut/mutate.py`, not `scratchpad/mutate.py`. The agent
that hit the collision adopted exactly this (`scratchpad/7a803c7-mut/`) on
its own, after losing work to find it out; adopt it before writing the
first file, not after a collision teaches you to.

**The control must be present in the thing you are actually scanning.** Added
2026-12-23 after the adversarial reviewer of `f11969e` found the audit written
to satisfy this very rule had used a repo-wide string (`friendly-job-finder`)
as its control while scanning a *single commit object*. That string is not in
that commit message, so the control returned 0 -- sitting next to needle counts
of 0. **A zero needle count beside a zero control proves nothing**, and it
looks exactly like a clean result. Scope the control to the scope of the scan:
scanning one object, pick a string you have confirmed is in that object;
scanning a branch tree, remember that `/workspace` is the MAIN checkout and a
search there does not see an unmerged branch's files at all.

The first is stronger: it walks every object in the object database whether
reachable from a ref or not, so it also catches dangling blobs an amended
commit left behind. Pair it with `grep -rn` over the working tree, since a
value can be absent from history and present in the current source — which
is exactly how the same secret came back a second time, re-committed into
the test file written to prove it had been removed.

**CORRECTED 2026-12-24: that pairing must be `command grep -rn`, not
`grep -rn`.** As written it was this file contradicting itself across
fourteen lines -- the section immediately below documents that bare `grep`
here skips gitignored files, and `.env`, `docx-samples/` and
`tracker-export-*.json` are the gitignored files that same section names as
the ones most likely to hold a secret. Demonstrated on the live repo on
2026-12-24 with a string confirmed present in `/workspace/.env` (four
occurrences, control run first): `grep -rl <string> .` does **not** list
`./.env`; `command grep -rl <string> .` does. The recursive form is the
hazard -- naming the file explicitly (`grep -c <string> .env`) works fine,
which is exactly why this reads as safe.

The two PIPED commands above are safe as written, and were re-checked the
same day: `-a` overrides the binary-skipping that would otherwise apply, so
`git cat-file --batch-all-objects --batch | grep -aF -o -f needles.txt`
returns the same 1,705 through the shell function as through
`command grep`. It is only the `-r` working-tree sweep that silently
narrows. **This 1,705 is the same growing count as the `-a` section above
("The `-a` is not optional...") -- it was 1,150 on 2026-12-16, 1,705 here on
2026-12-24, 1,735 by 2026-12-25's review-fix pass, and higher again by the
time anyone reads this. Cross-referenced 2026-12-25 because the two
sections had drifted out of sync with no pointer between them; treat
neither number as current.**

It then happened a THIRD time, on 2026-12-16, in a new shape worth naming:
the PM removed a friend's name from a script, wrote a git-bug comment
reporting the removal, and **quoted the name verbatim in that comment**.
git-bug comments are git objects, so the write-up put the value back into the
object database, reachable from the bug's own ref. The audit that was supposed
to catch this was the `-a`-less command above, which cannot catch anything.
So: when reporting the removal of a value, **do not quote the value.** Say
what shape it was and where it was. The report is itself a commit.

### Related exception: bare `grep` in this shell SKIPS GITIGNORED FILES

`grep` is a shell **function** here, not the binary. `declare -f grep` shows it
routing to `ugrep` with `--ignore-files -I --exclude-dir=.git`. Measured
2026-12-21 in a scratch repo with one tracked and one gitignored file both
containing the same canary:

    grep -rn "canary" .            -> tracked.txt only
    command grep -rn "canary" .    -> tracked.txt AND ignored.txt

So a working-tree search for a sensitive value **silently skips exactly the
files most likely to hold it** -- in this repo that is `docx-samples/`,
`tracker-export-*.json`, `tracker-export-README.md`, `.env` and
`.worktrees/`. `-I` additionally skips binary files, which is the same hazard
as the missing `-a` above, and `--exclude-dir=.git` hides the object
database.

**For any "does this value exist anywhere" question, use `command grep`**, and
keep the positive control. The control catches the `-a` case but NOT this one:
a control string that lives in a tracked file is found whether or not ignored
files are searched. The two traps need separate checks.

An agent on 2026-12-21 also hit the inverse -- bare `grep` returning nothing
for strings definitely present in a file it was verifying -- and nearly
concluded a revert had failed. It verified with a `python3` byte comparison
instead, which is the right instinct.

Lint, test and build filters are unaffected; this is specifically about
using a token-reducing filter as a search tool. A filter whose job is to
drop output is the wrong instrument for proving an absence.

### A Postgres error reaches the logs as the word "error"

Found by the `fable` reviewer of `d09a192`, 2026-12-23, while tracing why
neither of two live 500s could be diagnosed. `apps/api/src/email/import/
routes.ts`'s `failure()` has **no branch for Postgres errors**, so any
`DatabaseError` falls through to a generic 500 — and the log line records
`{ errorName }`, where a pg `DatabaseError`'s `.name` is **literally the
string `"error"`**. Verified against the live server.

So the SQLSTATE is never logged: a deadlock (`40P01`), a foreign-key violation
(`23503`), a CHECK violation and a null violation are **indistinguishable in
the logs**, and all reach the user as the same sentence. When Nicole hit two
500s during a live run, asking her for the server logs would not have helped —
the logs were as blind as the PM was.

**Whenever logging a caught database error, log `err.code` and, where present,
`err.constraint`.** `errorName` alone is worthless for this error class. The
email-import feature alone now has four CHECK constraints and five FK columns,
and "something failed" does not distinguish them. Ticket `5369e20` carries the
fix for that one route; the lesson generalises to every `catch` that logs.

**CORRECTED 2026-12-24 on both counts. The fix has LANDED, and it did not
land under `5369e20`.** `apps/api/src/email/import/routes.ts` now has a
`DatabaseError` branch that logs
`{ errorName, code: err.code, constraint: err.constraint }` and returns the
500 -- shipped by ticket **`fdeb402`** in commit `f52c5fa` ("Sanitize NUL out
of the email-import write path, log SQLSTATE on failure"). `5369e20` is still
**open**, but it is the investigation into the two unexplained 500s, not the
carrier of this fix; its own comments record `fdeb402` as the related work.
So the present-tense claim above -- "`failure()` has **no branch for Postgres
errors**" -- no longer describes the file, and an agent sent to `5369e20` to
add the logging would find it already there. The generalised lesson (log
`err.code` and `err.constraint` in every `catch` that logs a database error)
is unchanged and is still not applied everywhere.

### Related exception: do not diagnose a RED test run through `rtk`

`rtk`'s test filter is built to show failures only, which is exactly what you
want on a green-to-red transition and exactly wrong once something is already
red. On 2026-12-16 a red `apps/api` gate produced **nine lines** through
`rtk`: a duration, `ERR_PNPM_RECURSIVE_RUN_FIRST_FAIL`, and the exit status.
No test names, no assertion text, nothing to diagnose from — and the run had
to be repeated from scratch (about 140 seconds, or 316 under the contention
that caused the red in the first place) with raw `pnpm` before anything could
be learned.

So: use `rtk` to find out WHETHER the suite is green. The moment it is not,
re-run the failing package with plain pnpm and capture it to a file:

    pnpm --filter @friendly-job-finder/api test > /tmp/gate.log 2>&1

Same principle as the exception above — a filter whose job is to drop output
cannot be the instrument you reach for when you need the output.

**Important**: Even in command chains with `&&`, use `rtk`:
```bash
# ❌ Wrong
git add . && git commit -m "msg" && git push

# ✅ Correct
rtk git add . && rtk git commit -m "msg" && rtk git push
```

## RTK Commands by Workflow

**Everything from here down is RTK's own generated boilerplate (`rtk init`),
not a measurement of this project. Audited 2026-12-24:**

- **`rtk lint` and `rtk vitest` are listed below and DO NOT WORK HERE.** They
  invoke `eslint`/`vitest` directly; re-run 2026-12-24, they fail with
  `Command "eslint" not found` and `Command "vitest" not found`. The Project
  Stack and Session Recovery sections both say so; this table was never
  updated to agree. Use the pnpm workspace scripts.
- **The savings percentages are the tool's own published claims, not
  measurements on this repo, and were not verified.** The two that this file
  does measure elsewhere are `rtk git log -p` (a ~20,000x reduction, because
  it drops diff bodies -- not a saving) and `rtk` on a red suite (nine lines,
  nothing diagnosable). Treat a percentage here as advertising.
- Everything else below was left as the tool generated it. `rtk grep -c` was
  spot-checked and does run raw as the note claims.

### Build & Compile (80-90% savings)
```bash
rtk cargo build         # Cargo build output
rtk cargo check         # Cargo check output
rtk cargo clippy        # Clippy warnings grouped by file (80%)
rtk tsc                 # TypeScript errors grouped by file/code (83%)
rtk lint                # ESLint/Biome violations grouped (84%)
rtk prettier --check    # Files needing format only (70%)
rtk next build          # Next.js build with route metrics (87%)
```

### Test (60-99% savings)
```bash
rtk cargo test          # Cargo test failures only (90%)
rtk go test             # Go test failures only (90%)
rtk jest                # Jest failures only (99.5%)
rtk vitest              # Vitest failures only (99.5%)
rtk playwright test     # Playwright failures only (94%)
rtk pytest              # Python test failures only (90%)
rtk rake test           # Ruby test failures only (90%)
rtk rspec               # RSpec test failures only (60%)
rtk test <cmd>          # Generic test wrapper - failures only
```

### Git (59-80% savings)
```bash
rtk git status          # Compact status
rtk git log             # Compact log (works with all git flags)
rtk git diff            # Compact diff (80%)
rtk git show            # Compact show (80%)
rtk git add             # Ultra-compact confirmations (59%)
rtk git commit          # Ultra-compact confirmations (59%)
rtk git push            # Ultra-compact confirmations
rtk git pull            # Ultra-compact confirmations
rtk git branch          # Compact branch list
rtk git fetch           # Compact fetch
rtk git stash           # Compact stash
rtk git worktree        # Compact worktree
```

Note: Git passthrough works for ALL subcommands, even those not explicitly listed.

### GitHub (26-87% savings)
```bash
rtk gh pr view <num>    # Compact PR view (87%)
rtk gh pr checks        # Compact PR checks (79%)
rtk gh run list         # Compact workflow runs (82%)
rtk gh issue list       # Compact issue list (80%)
rtk gh api              # Compact API responses (26%)
```

### JavaScript/TypeScript Tooling (70-90% savings)
```bash
rtk pnpm list           # Compact dependency tree (70%)
rtk pnpm outdated       # Compact outdated packages (80%)
rtk pnpm install        # Compact install output (90%)
rtk npm run <script>    # Compact npm script output
rtk npx <cmd>           # Compact npx command output
rtk prisma              # Prisma without ASCII art (88%)
rtk uv run <cmd>        # Compact uv project command output
```

### Files & Search (60-75% savings)
```bash
rtk ls <path>           # Tree format, compact (65%)
rtk read <file>         # Code reading with filtering (60%)
rtk grep <pattern>      # Search grouped by file (75%). Format flags (-c, -l, -L, -o, -Z) run raw.
rtk find <pattern>      # Find grouped by directory (70%)
```

### Analysis & Debug (70-90% savings)
```bash
rtk err <cmd>           # Filter errors only from any command
rtk log <file>          # Deduplicated logs with counts
rtk json <file>         # JSON structure without values
rtk deps                # Dependency overview
rtk env                 # Environment variables compact
rtk summary <cmd>       # Smart summary of command output
rtk diff                # Ultra-compact diffs
```

### Infrastructure (85% savings)
```bash
rtk docker ps           # Compact container list
rtk docker images       # Compact image list
rtk docker logs <c>     # Deduplicated logs
rtk kubectl get         # Compact resource list
rtk kubectl logs        # Deduplicated pod logs
```

### Network (65-70% savings)
```bash
rtk curl <url>          # Compact HTTP responses (70%)
rtk wget <url>          # Compact download output (65%)
```

### Meta Commands
```bash
rtk gain                # View token savings statistics
rtk gain --history      # View command history with savings
rtk discover            # Analyze Claude Code sessions for missed RTK usage
rtk proxy <cmd>         # Run command without filtering (for debugging)
rtk init                # Add RTK instructions to CLAUDE.md
rtk init --global       # Add RTK to ~/.claude/CLAUDE.md
```

## Token Savings Overview

| Category | Commands | Typical Savings |
|----------|----------|-----------------|
| Tests | vitest, playwright, cargo test | 90-99% |
| Build | next, tsc, lint, prettier | 70-87% |
| Git | status, log, diff, add, commit | 59-80% |
| GitHub | gh pr, gh run, gh issue | 26-87% |
| Package Managers | pnpm, npm, npx | 70-90% |
| Files | ls, read, grep, find | 60-75% |
| Infrastructure | docker, kubectl | 85% |
| Network | curl, wget | 65-70% |

Overall average: **60-90% token reduction** on common development operations.
<!-- /rtk-instructions -->