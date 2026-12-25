# Development Workflow

This project is run as an AI software team. Claude acts as **project manager**:
it owns the ticket backlog, dispatches implementation agents, gates every merge
behind adversarial review, and performs the merges itself.

## Environment

- Claude runs inside a Docker container. Only the project folder is mounted at /workspace.
- Claude may commit but never pushes. There are no SSH keys or git credentials in the container. Nicole pushes from her Mac.
- Worktrees live in `.worktrees/` inside the repo, which is gitignored. Never write outside /workspace, because anything else vanishes when the container restarts.

## Project Stack

**friendly-job-finder**: a job-application tracker and manager. Not a job
board — it tracks application status via a connected email account, surfaces
it on a dashboard, and runs application-assistant bots (branded "ApplyBot",
one word) that navigate to a job posting and fill out the application,
pausing and surfacing to the user on anything uncertain or explicitly
disallowed by their preferences.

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
  the Session Recovery section 230 lines further down. The entry points are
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

  **A worktree always reports one test differently from /workspace.**
  `apps/api/test/dev-env.test.ts` has a case conditional on `.env` being
  present, and `.env` exists only at the repo root, never in a worktree. So
  the same commit reads one higher on *passed* and one lower on *skipped* in
  /workspace than it does in `.worktrees/<id>` -- the TOTAL is identical. As
  of 2026-12-20 that is /workspace 2179 passed / 15 skipped versus a worktree
  2178 / 16. Three separate agents have each had to work this out and explain
  it in a report, and it reads exactly like a test the diff broke. State the
  worktree figure when dispatching, and compare totals, not the split.
- **Lint/format**: Biome (one tool, fast) — not ESLint+Prettier.
- **Frontend polish**: Tailwind CSS + shadcn/ui + Framer Motion, especially
  for the logged-out splash page — this should look sharp, not placeholder.
- **Task running**: plain pnpm workspace scripts (`pnpm -r build/test/lint`)
  — no Turborepo until the package count justifies it.
- Commands run through `rtk` (see the RTK section below) — build, test,
  lint, git, pnpm, every one of them, not a sample.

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

- **Never let an agent background a long test run and then wait for it.** Five
  agents stranded themselves this way on 2026-12-15/16: each backgrounded a
  suite, then stopped to wait for a completion notification that never came
  because nothing was tracking the job. Every one had to be pinged back. The
  apps/api suite takes about three minutes and apps/web takes seconds, so
  backgrounding buys nothing. Say so in the dispatch prompt: run tests in the
  FOREGROUND and wait for them.
- **Tell every agent to COMMIT BEFORE running a long suite.** The
  foreground-only rule above has now failed **ten times**, across every model
  on the roster, despite being stated at the top of each dispatch prompt in
  bold. Telling them harder does not work. What does work is making the
  failure harmless: an agent that commits its WIP before launching a
  three-minute test run and then strands itself costs a ping, while one that
  does not costs a blind WIP commit by the PM and risks hours. Two agents have
  already needed rescuing that way (`4b32bc9`, `cfb31a6`), and on 2026-12-23 a
  third stranded with a modified test file and **no commits on its branch at
  all**.

  So put both instructions in: run tests in the foreground, AND commit
  anything you have before you run them. Prevention has a 90% failure rate
  here; containment has not failed yet.

  **THE ROOT CAUSE, FOUND 2026-12-24 AFTER TWENTY STRANDINGS: "foreground" is
  auto-backgrounded at two minutes.** The Bash tool's default timeout is
  **120000 ms**. The `apps/api` suite takes **166 to 227 seconds** -- six gate
  runs measured that day: 166, 182, 194, 201, 212, 227. **So a suite launched
  in good faith as a foreground run exceeds the default timeout and the
  harness moves it to the background, every single time.** Stranding number
  twenty said so explicitly: *"I started the full suite, but it exceeded the
  2-minute tool timeout and the harness moved it to background."* That agent
  had followed the instruction exactly.

  This reframes the whole problem. A share of the twenty -- probably most --
  were not agents ignoring the rule. They were agents obeying it and being
  overridden by a default they were never told about, then correctly
  concluding that a backgrounded job would notify them.

  **So the instruction that actually works is not "run it in the foreground".
  It is: PASS AN EXPLICIT TIMEOUT.** Put `timeout: 600000` on any Bash call
  running a full suite. Say that in the dispatch prompt, in those words,
  because "foreground" is not something the agent fully controls and
  "don't background it" is advice it cannot follow.

  Keep the commit-first containment regardless: it has made every one of
  these cost a single ping.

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

  **A REVIEWER has nothing to commit, so the commit-first containment does not
  cover it.** Its work is analysis, and that lives in its transcript, which
  survives -- so a ping recovers it at the cost of one round trip. But the
  containment only works if the PM NOTICES, and a stranded reviewer's
  completion notification looks like a finished review until you read it: this
  one's entire result was a sentence about waiting for notifications. **Read
  what a review actually returned before treating it as a verdict**, and
  re-check the worktree is clean and committed, which is what tells you the
  stranding was free.

  **A reviewer that has returned a verdict may still be LIVE. Do not send a
  fix into a worktree its reviewer is still reading.** Same ticket, same day:
  the PM pinged the stranded reviewer back and, in the same breath, sent the
  one-clause fix to the implementer. The reviewer continued past its own
  verdict, watched a commit appear underneath it, and asked -- correctly --
  whether that was a deliberate follow-up or an unrelated concurrent touch. It
  then re-verified against the final state and named the right merge
  candidate, so nothing was lost. But the review and the fix were editing and
  reading one tree at the same time, and a minute's different timing would
  have had the reviewer diffing a moving target. Let the reviewer go quiet
  first, or tell it explicitly that a fix is incoming and which commit to
  treat as the candidate.

- **Every agent's description names its model**, like `[sonnet] implement config loader` or `[opus] adversarial review auth`. The model parameter must match the description and the ticket's `model:` label.
- Each agent prompt states the bug ID, worktree path and branch, acceptance criteria, and to commit on that branch only.
- Agents do not merge, do not create tickets, and report back.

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
verdict, the findings that drove it, and anything left unfixed. Until that
comment exists the reviewer's reasoning lives only in the PM's session
context, and that context does not survive a container recreate.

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

   git merge --no-ff ticket/<branch>
   git worktree remove .worktrees/<id>
   git-bug bug status close <BUG_ID>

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
# RTK (Rust Token Killer) - Token-Optimized Commands

## Golden Rule

**Always prefix commands with `rtk`**. If RTK has a dedicated filter, it uses it. If not, it passes through unchanged. This means RTK is always safe to use.

### Exception: never use `rtk git log -p` to search history for content

`rtk git log -p` **discards diff bodies.** Measured on this repo, 2026-12-10:
`rtk git log -p --all` emitted **1,798 bytes** where raw `git log -p --all`
emitted **12,999,040**. So any `rtk git log -p ... | grep` that finds nothing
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
bound the comment needs. Three assertions the PM never looked at bind far
tighter than the one it did, and **the tightest is in a PRE-EXISTING test the
diff never touched**: it asserts a prompt payload contains
`floor(original * 1.4)` for a fixture paragraph that happens to be exactly 75
characters, which is precisely the break-even `FLOOR / pct`. That single
coincidence pins the constant from above.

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