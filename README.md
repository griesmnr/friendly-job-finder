# friendly-job-finder

A job-application tracker and manager: it tracks application status via a
connected email account and surfaces it on a dashboard. Core tracking (v1 --
tracker, live job search, match scoring) is done. ApplyBot, the
application-assistant bot that navigates to a job posting and fills it out
-- pausing and surfacing to the user on anything uncertain or disallowed by
their preferences -- is in active development, not hypothetical. See
`docs/applybot-form-filling.md` for how it actually fills a form.

## Architecture, briefly

This is a pnpm workspace with three packages. `apps/api` is a Fastify
server (`src/server.ts`) that owns Postgres, Google OAuth + Gmail reading,
job search against several ATS sources (Greenhouse, Lever, Ashby, and
others -- see `.env.example`), AI-backed resume parsing and match scoring
via the Anthropic API, and ApplyBot's worker. `apps/web` is a Vite + React
dashboard that talks to the API only through same-origin `/api` requests
(Vite's dev proxy forwards those to the API in development; something else
will need to in production, since `apps/api` has no CORS plugin). `packages/shared`
holds types and utilities both apps import, so request/response shapes
can't drift between them unnoticed.

Postgres is two entirely separate containers, not two databases in one: a
`postgres` service holding real, imported application data, and a
`postgres-test` service holding nothing but disposable fixtures that the
test suite is free to TRUNCATE on every run. They exist as separate
containers (not just separate `POSTGRES_DB` values in the same one) so a
single misconfigured env var can't make a test run reach real data --
`apps/api/test/helpers/test-db-guard.ts` is the other half of that guard,
refusing to TRUNCATE anything whose database name doesn't end in `_test`.

ApplyBot sits downstream of the tracker, not beside it: its job queue is a
plain Postgres table (`applybot_jobs`, `apps/api/src/applybot/jobs.ts`),
claimed with `FOR UPDATE SKIP LOCKED` rather than a message broker, and its
worker (`apps/api/src/applybot/worker.ts`) drives a real, sandboxed Chromium
to fill out application forms it is handed by the tracker's job data. It
reads from and writes status back into the same tables the dashboard
reads -- there is no separate ApplyBot datastore -- and nothing in it runs
automatically: a human (or agent) starts the worker explicitly with
`pnpm --filter @friendly-job-finder/api applybot:worker` once the stack is
up.

## Prerequisites

- Docker Desktop, on the machine you'll run `docker compose` from (a Mac,
  in Nicole's setup -- see "Two machines, two scripts" below).
- A `.env` file. Copy `.env.example` to `.env` and fill in real values --
  `.env.example` documents every variable, including which ones must be
  left commented out and why. **Never commit `.env`**; it is gitignored on
  purpose and `.env.example` is the tracked reference.
- Node 22 and pnpm are only needed if you intend to run `pnpm` commands
  *outside* the dev container. Inside it, both are already installed
  (`Dockerfile` installs Node 22 from NodeSource; the Ubuntu 24.04 package
  is Node 18 and too old for current pnpm).

## Bringing the stack up

All of this runs from the host (the Mac), not from inside any container,
since the container doesn't exist yet at the first step.

```bash
# 1. Postgres + the disposable test Postgres. No --profile needed: these
#    two have no profile gate and come up with a bare `up -d`.
docker compose up -d

# 2. The dev container (tooling: Node, pnpm, git-bug, rtk, Claude). This
#    one DOES need the profile, and --build, because the image has to be
#    built at least once (it compiles git-bug from source).
docker compose --profile dev up -d --build dev

# 3. A shell inside it.
docker compose exec dev bash
```

`docker compose --profile dev up -d --build dev` brings `postgres` up
first automatically (`depends_on: condition: service_healthy`), so step 1
is there for clarity, not because step 2 needs it run separately.

Getting a shell does not start the app -- `dev`'s process is just
`sleep infinity` (reaped by `tini` via `init: true`, as of ticket 98485fe,
so orphaned child processes don't accumulate as zombies forever). Nothing
inside the container starts automatically; the next section is run by
hand, every time.

## Starting the two dev servers

From inside the container (the shell from step 3 above), in two separate
terminals/panes:

```bash
# One-time, and again after any migration is added:
pnpm --filter @friendly-job-finder/api migrate:up

# Terminal A: the API (Fastify). Listens on :3000 (overridable via PORT).
pnpm --filter @friendly-job-finder/api dev

# Terminal B: the web dashboard (Vite). Listens on :5173.
pnpm --filter @friendly-job-finder/web dev
```

Both ports are published to the host at `127.0.0.1:3000` and
`127.0.0.1:5173` (see `docker-compose.yml`'s `dev` service), so once both
commands are running, **the app is at `http://localhost:5173`** on the
host Mac. The dashboard reaches the API through Vite's dev proxy
(`apps/web/vite.config.ts`: `/api` -> `http://localhost:3000`), not a
direct cross-origin request, so you should not need to open :3000
yourself except to hit the API directly.

`apps/api`'s `dev` script is not a bare `tsx watch src/server.ts` --
it's `tsx scripts/dev.ts`, a small wrapper that loads the repo-root `.env`
itself and layers it *over* whatever's already ambient in the shell (file
wins over ambient, per ticket 75235c3), because neither Node's `--env-file`
nor a standard dotenv loader does that, and a stale exported value would
otherwise silently shadow a correct `.env` forever.

## Two machines, two scripts (and why they aren't in this repo)

Nicole runs this as an AI-managed project (see `CLAUDE.md`): Claude runs
*inside* the dev container above and does most of the work; Nicole starts
and recreates that container *from* her Mac. Four scripts automate that
loop -- `up.sh`, `start.sh`, `recreate.sh`, `add-resume.sh` -- and they are
gitignored, so a fresh clone (this one included) does not have them. That
is a deliberate choice for this ticket, not an oversight: auditing all four
(`up.sh`, `start.sh`, `recreate.sh` are clean of secrets and host-specific
values; `add-resume.sh`, however, ships with a real friend's resume
filename -- a first and last name -- hardcoded as its default argument,
exactly the kind of personal detail its own header comment exists to keep
out of the paper trail) turned up a concrete reason not to commit at least
one of them as-is, and a sanitized `.example` twin of that same script would
just be a second copy to keep in sync by hand, forever, with no enforcement
if it drifts. Documenting what they *do* here, instead, survives their loss
without carrying either risk. The commands above reproduce everything they
automate for a first-time start; what follows is the knowledge that would
otherwise exist only in those untracked files, kept here so losing them
(or cloning this repo somewhere else) doesn't lose it too:

- **`up.sh`** (run on the Mac) runs the two `docker compose` commands above
  (with `--build`) and then hands off to `start.sh` inside the container --
  by default resuming Claude's last session there, or dropping to a shell
  with `--shell`, or verifying nothing and changing nothing with `--check`.
  Because `up -d --build` can replace the `dev` container if the build
  produces a different image (depending on the build cache, unpredictably),
  it detects an already-running Claude session first and asks before
  continuing, rather than silently ending it.
- **`start.sh`** (run inside the container) starts Claude Code with the
  flags this project needs: `IS_SANDBOX=1` (the binary refuses
  `--dangerously-skip-permissions` for root, which this container runs as,
  unless this is set), `--dangerously-skip-permissions` (no permission
  prompts, since agents run unattended), and `--remote-control` (visible
  from the Claude mobile app / claude.ai). It auto-detects whether a
  session exists in this project's transcript directory and resumes it
  (`--continue`) if so, rather than hardcoding that flag, since the
  transcript volume can legitimately be empty.
- **`recreate.sh`** (run on the Mac) force-recreates the `dev` container so
  a `docker-compose.yml` change to that service actually takes effect --
  a plain `up -d` will not pick one up on an already-existing container.
  It never touches `postgres` or `postgres-test`, runs no migrations, and
  only reads row counts; the thing it deliberately *does* do is end
  whatever Claude session was running, since Claude runs inside the
  container being replaced.
- **`add-resume.sh`** (run on the Mac) moves a `.docx` resume out of
  `~/Downloads` into the gitignored `docx-samples/real/` for ApplyBot
  form-filling testing (see `docs/applybot-form-filling.md`), renaming it
  to `friend-N.docx` on the way so a real name never ends up quoted in a
  report or a git-bug comment.

Both `up.sh` and `recreate.sh`'s container-replacement risk has one
mitigating fact worth tracking even without the scripts: transcripts live
in the named Docker volume `claude-projects-data`, which outlives the
container (not the writable layer), so `start.sh`'s auto-resume normally
survives a rebuild -- except the *first* rebuild after that volume was
introduced (ticket `16bc82a`), which still lands fresh exactly once. What
never survives a rebuild, every time: the OAuth credential and
`settings.json`. `CLAUDE.md`'s "Session Recovery" section is the
authoritative, current procedure a Claude session follows to rebuild its
picture of the world after one of these replaces the container -- this
section exists so the *scripts'* knowledge isn't lost, not to duplicate
that procedure.

## Running tests

`pnpm -r test` (apps/api especially) TRUNCATEs its tables in `beforeEach` --
see `apps/api/test/db.test.ts` and friends. **Never run it against the same
Postgres you use for real data or `pnpm dev`.** Ticket dc5fe83 exists
because that happened once already and silently wiped 140 real rows.

Use the dedicated test database instead:

```bash
# One-time (or whenever docker-compose.yml changes): bring up the
# dedicated test Postgres container -- a separate container, volume and
# port from the one `pnpm dev` uses.
docker compose up -d postgres-test

# One-time (or after adding a migration): migrate the TEST database, not
# the real one -- note the overridden POSTGRES_* vars.
#
# Inside the dev container:
POSTGRES_HOST=postgres-test POSTGRES_PORT=5432 \
POSTGRES_USER=jobsearch_test POSTGRES_PASSWORD=jobsearch_test POSTGRES_DB=jobsearch_test \
pnpm --filter @friendly-job-finder/api migrate:up

# On the Mac host (outside Docker), use the published port instead:
POSTGRES_HOST=localhost POSTGRES_PORT=5433 \
POSTGRES_USER=jobsearch_test POSTGRES_PASSWORD=jobsearch_test POSTGRES_DB=jobsearch_test \
pnpm --filter @friendly-job-finder/api migrate:up

# Every test run: same override, plus ALLOW_TEST_DB_TRUNCATE=1.
#
# Inside the dev container:
ALLOW_TEST_DB_TRUNCATE=1 \
POSTGRES_HOST=postgres-test POSTGRES_PORT=5432 \
POSTGRES_USER=jobsearch_test POSTGRES_PASSWORD=jobsearch_test POSTGRES_DB=jobsearch_test \
pnpm -r test

# On the Mac host (outside Docker), use the published port instead:
ALLOW_TEST_DB_TRUNCATE=1 \
POSTGRES_HOST=localhost POSTGRES_PORT=5433 \
POSTGRES_USER=jobsearch_test POSTGRES_PASSWORD=jobsearch_test POSTGRES_DB=jobsearch_test \
pnpm -r test
```

`apps/api/test/helpers/test-db-guard.ts` refuses to TRUNCATE anything
unless `POSTGRES_DB` ends in `_test` **and** `ALLOW_TEST_DB_TRUNCATE=1` is
set, re-checked on every run -- so a plain `pnpm -r test` run against
whatever `.env` already has configured (your real dev database) fails
loudly instead of deleting anything. See that file and `.env.example`'s
"Postgres (tests)" section for the full reasoning.
