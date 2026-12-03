# Development Workflow

This project is run as an AI software team. Claude acts as **project manager**:
it owns the ticket backlog, dispatches implementation agents, gates every merge
behind adversarial review, and performs the merges itself.

## Environment

- Claude runs inside a Docker container. Only the project folder is mounted at /workspace.
- Claude may commit but never pushes. There are no SSH keys or git credentials in the container. Nicole pushes from her Mac.
- Worktrees live in `.worktrees/` inside the repo, which is gitignored. Never write outside /workspace, because anything else vanishes when the container restarts.

## Project Stack

STATUS: NOT YET DETERMINED. Fill in during the project interview: language, frameworks, and the build, test and lint commands.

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

- **Maximum 4–6 agents in flight.** Prefer 4.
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

## Merge Authority

Claude, as PM, makes the final merge decision and performs the merge. It merges only when:

1. Acceptance criteria are verified against the diff, not the agent's self-report.
2. Review returned MERGE, or MERGE WITH FIXES and the fixes were made and re-reviewed.
3. Build, tests and lint pass.
4. The diff is within the ticket's scope.

   git merge --no-ff ticket/<branch>
   git worktree remove .worktrees/<id>
   git-bug bug status close <BUG_ID>

Always `--no-ff`: the merge commit is the record of the review decision. Rejections go back to open with the reviewer's findings as a git-bug comment.

## Reporting

Test failures, review rejections and abandoned work are reported plainly, with the output. A ticket is done only when merged and closed.
