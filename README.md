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
- A Google Cloud OAuth client (a Client ID and secret) for
  `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` in `.env`. Sign-in is Google
  OAuth only (one consent flow grants both identity and Gmail read access
  -- see `CLAUDE.md`), and `apps/api` does not refuse to start without
  these (`GOOGLE_CLIENT_ID` is read lazily, per-request); the app still
  boots and serves the splash page, but there is no way to get past it
  without a real client.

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

**Is the database itself up to date?** Bringing Postgres up does not mean
its schema is current -- a migration can merge on `main` without anyone
running `migrate:up` against the one database Nicole actually uses (ticket
9e93d4b). Once the API is running (next section), `GET /health`'s
`migrationDrift` field answers this without anyone having to remember to
ask: `[]` means current (every migration file in `apps/api/migrations/`
has an applied row), a non-empty array names exactly which migration files
have no applied row -- including every file on disk when the database has
never been migrated at all, which is real drift, never read as "current" --
and `null` means the check itself could not complete, for any of several
reasons (an unreachable database, an unconfigured/misconfigured connection,
an unreadable `apps/api/migrations/` directory, a probe timeout, or a query
failure), never "the database was unreachable"
specifically and never "current". It never applies anything on its own; if
it names a migration, the fix is still the `migrate:up` step in the next
section.

```bash
# From the host (or any shell that can reach :3000 directly -- see the
# note on ports below for why that's usually not needed): a one-line way
# to check drift without a browser.
curl -s http://localhost:3000/health | python3 -m json.tool
```

## Starting the two dev servers

From inside the container (the shell from step 3 above):

```bash
# First time only (fresh clone or fresh container). pnpm 11+ will
# auto-install on the next `pnpm run` anyway if node_modules is missing,
# but that turns a multi-minute network install into something that
# happens silently inside "starting the dev server" instead of a step you
# took on purpose -- and on the Mac-host path below, an older pnpm does
# NOT auto-install at all; it just fails with `tsx: not found`.
pnpm install
```

```bash
# One-time, and again after any migration is added -- but ONLY when the
# repo is on `main`. This targets the real `jobsearch` database: its
# credentials come from docker-compose.yml's `env_file: - .env`, which is
# ambient in this container regardless of what branch the worktree is on.
# Running this from an unmerged branch leaves `jobsearch` ahead of the
# code and breaks the dev app -- merge first, then migrate. `up.sh`
# enforces this with a hard refusal (see below); running the command
# directly does not, so check `git rev-parse --abbrev-ref HEAD` yourself
# first.
pnpm --filter @friendly-job-finder/api migrate:up
```

In two separate terminals/panes:

```bash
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

**Merging a change to `packages/shared` still needs something from whoever
merges it: run `pnpm -r build` (or at least `pnpm --filter
@friendly-job-finder/shared build`) before running either suite** -- neither
suite rebuilds `packages/shared` for you, and skipping this is how a merge
lands with both suites red against a stale `dist/` (see CLAUDE.md's
Adversarial Review Gate / Merge Authority rules, which require the full
suite of every package the diff touches).

What needs nothing extra is narrower: *starting or restarting `apps/api`'s
dev server.* `apps/api`'s `dev` script also rebuilds `packages/shared`
every time it starts (ticket a95ebc6), so the next `pnpm --filter
@friendly-job-finder/api dev` (or restart of it) rebuilds `packages/shared`
automatically before starting the API, instead of booting against a stale
`dist/` and crashing with a `SyntaxError` about a missing export. If the
rebuild itself fails (a real error in `packages/shared/src`), `pnpm dev`
says so immediately and refuses to start, naming `packages/shared` as the
cause, rather than starting and failing later with a confusing error deep
in `apps/api`'s own code. **`apps/web`'s dev server is not covered by this
at all** -- `vite` is run as a bare script there, unwrapped, so a shared
export that only web code references can still go stale against it.

The one gap on the `apps/api` side: if its `tsx watch` is already running
when the merge lands on disk, its *first* in-place restart (which does not
re-run this wrapper) can still hit the stale-`dist/` error once. Try the
lighter remedy first: `tsx watch` also watches
`packages/shared/dist/index.js`, so rebuilding shared
(`pnpm --filter @friendly-job-finder/shared build`) while the dev server is
still up and broken is often enough to make it reload on its own and come
back healthy, which is lighter than tearing down and restarting the whole
`pnpm dev` process. But `tsx watch` can wedge (ticket `182cf2d`) -- the
watch process alive with no server under it, ignoring every rebuild. If
rebuilding shared doesn't bring it back, restart `pnpm dev`; that rebuilds
shared itself (see above) and always works.

## Two machines, two scripts (and why they aren't in this repo)

Nicole runs this as an AI-managed project (see `CLAUDE.md`): Claude runs
*inside* the dev container above and does most of the work; Nicole starts
and recreates that container *from* her Mac. Four scripts automate that
loop -- `up.sh`, `start.sh`, `recreate.sh`, `add-resume.sh` -- and they are
gitignored, so a fresh clone (this one included) does not have them. That
is deliberate, for two different reasons depending on the script:
`up.sh`, `start.sh` and `recreate.sh` are single-machine operator tooling
tied to one side of the Docker boundary each -- `up.sh` and `recreate.sh`
explicitly refuse to run if `/.dockerenv` shows they're inside the
container, and `start.sh` is written to run only inside it -- and their
only generically-useful content is
the small set of `docker compose` / `claude` invocations the sections
above already give you directly -- committing them would add
Nicole's-laptop-specific automation around those same commands, not new
capability for a friends-scale reader. `add-resume.sh` is different in
kind: auditing all four for this ticket found it ships a real friend's
full name hardcoded as its own default argument -- exactly the
personal-data leak its header comment exists to prevent (it renames the
destination to `friend-N.docx` for that reason) -- so committing it as-is,
or a sanitized `.example` twin that would need to be hand-kept in sync
with it forever, was rejected outright for that script specifically.
Either way, what's worth keeping is what these four *guarantee*, not
their literal bytes, so that's captured here instead -- the commands
above already reproduce everything they automate for a first-time start;
what follows is the knowledge that would otherwise exist only in those
untracked files, kept here so losing them (or cloning this repo
somewhere else) doesn't lose it too:

- **`up.sh`** (run on the Mac) runs the two `docker compose` commands above
  (with `--build`), waits for both Postgres containers to report healthy,
  **migrates the real `jobsearch` database -- but only when the repo is on
  `main`; on any other branch it refuses outright**, for the same reason
  given above (an unmerged branch's migration leaves `jobsearch` ahead of
  the code), then prints `jobsearch`'s row counts (read-only) and hands
  off to `start.sh` inside the container. Flags: `--fresh` (start.sh gets
  told to open a new Claude session instead of resuming), `--shell` (drop
  to a shell instead of starting Claude), `--yes` (skip the prompt below
  without waiting), `--check` (run every verification step -- Docker,
  `.env`, container health -- and print what migration/data state it
  finds, but start or change nothing). Because `up -d --build` can replace
  the `dev` container if the build produces a different image (depending
  on the build cache, unpredictably), it detects an already-running Claude
  session first and asks before continuing, rather than silently ending
  it, unless `--yes` was given. What it never does, regardless of flags:
  write or truncate a row in `jobsearch` (it only ever reads row counts
  back to you), or touch `postgres-test`'s data at all.
- **`start.sh`** (run inside the container) starts Claude Code with the
  flags this project needs: `IS_SANDBOX=1` (the binary refuses
  `--dangerously-skip-permissions` for root, which this container runs as,
  unless this is set -- the documented fallback if that ever stops working
  is `claude --permission-mode acceptEdits`, which still prompts for Bash
  but auto-approves edits), `--dangerously-skip-permissions` (no permission
  prompts, since agents run unattended), and `--remote-control` (visible
  from the Claude mobile app / claude.ai). Plain `bash start.sh` auto-detects
  whether a session exists in this project's transcript directory and
  resumes it (`--continue`) if so, rather than hardcoding that flag, since
  the transcript volume can legitimately be empty. `--fresh` always starts
  a new session even when one could be resumed; `--continue` forces a
  resume and fails loudly, rather than silently starting fresh, if there is
  nothing to resume; `--check` prints what it would run and starts nothing.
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

# Every test run: the POSTGRES_* override, plus ALLOW_TEST_DB_TRUNCATE=1.
# That is the whole setup -- there is no migrate:up step to remember any
# more (see "Each run gets its own database" below).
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

### Each run gets its own database (ticket `fcfd39a`)

The commands above are unchanged, and if you are running the suite alone
you can stop reading here. What changed underneath is that `POSTGRES_DB` is
no longer the database the tests run in.

`apps/api`'s vitest `globalSetup` (`apps/api/test/setup/per-run-database.ts`)
creates a brand-new database for each suite invocation, named
`vt_<worktree>_p<pid>_t<time>_r<random>_test`, migrates it from
`apps/api/migrations/`, runs the suite against it, and drops it at the end.
`POSTGRES_DB` is the database it connects *through* to issue that
`CREATE DATABASE`; it is never written to. The generated name always ends
in `_test`, so the guard above applies to it completely unmodified.

Two consequences worth knowing:

- **No `migrate:up` against the test database any more.** The suite
  migrates its own, from scratch, every run (~150ms for 31 migrations
  in-process, versus 12.6s through a cold `pnpm migrate:up`). A migration
  you just added is picked up with no extra step.
- **Two agents can run suites at the same time.** Measured on this repo:
  two full `apps/api` suites started simultaneously, both green at
  2003 passed / 15 skipped, 156s wall clock for the pair against 124s for
  one alone -- so pairing costs about 1.24x per suite and still finishes
  well ahead of running them back to back.

This fixes two distinct failure modes that both used to surface as a
confusing red on somebody else's work. The *transient* one is two runs
interleaving their `TRUNCATE`s (`deadlock detected`, duplicate keys, FK
violations). The *persistent* one is a `migrate:up` from an unmerged
worktree leaving a table behind in `jobsearch_test`, which
`scripts/reset-user.ts`'s live foreign-key audit then reads as drift --
that one survives every truncation and reds every later run until somebody
drops the table, and serializing suite runs would not have prevented it at
all.

What it does **not** fix: CPU contention. Two suites on one machine still
compete, and `waitFor`-based React tests in `apps/web` touch no database
yet still fail under load. A run that takes materially longer than its
baseline (~130s for `apps/api`) is reporting contention, and a red from
such a run should be re-measured on a quiet machine before it is believed.

Housekeeping, in the rare case you need it:

```bash
# Keep this run's database instead of dropping it, to inspect what the
# suite left behind. The run prints the name; it is swept automatically
# once it is two hours old, so this cannot accumulate.
#
# You will also see vt_*_test databases you did not ask to keep. A run
# that is interrupted leaks one -- a plain Ctrl-C does it, and so does any
# tool that times out and kills the run, which is routine here because the
# suite takes ~2 minutes. That is expected, not a sign of damage; the next
# run sweeps anything over two hours old.
KEEP_TEST_DATABASE=1 ALLOW_TEST_DB_TRUNCATE=1 \
POSTGRES_HOST=postgres-test POSTGRES_PORT=5432 \
POSTGRES_USER=jobsearch_test POSTGRES_PASSWORD=jobsearch_test POSTGRES_DB=jobsearch_test \
pnpm --filter @friendly-job-finder/api test

# List what is on the test container right now. Anything named vt_*_test
# that is more than two hours old is swept by the next run; anything else
# was made by hand and is yours to remove.
PGPASSWORD=jobsearch_test psql -h postgres-test -p 5432 -U jobsearch_test \
  -d jobsearch_test -tAc "SELECT datname FROM pg_database ORDER BY 1"
```
