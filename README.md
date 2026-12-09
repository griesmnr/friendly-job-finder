# friendly-job-finder

A job-application tracker and manager: it tracks application status via a connected email account, surfaces it in a dashboard, and will eventually run application-assistant bots.

## Running tests

`pnpm -r test` (apps/api especially) TRUNCATEs its tables in `beforeEach` —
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
ALLOW_TEST_DB_TRUNCATE=1 \
POSTGRES_HOST=postgres-test POSTGRES_PORT=5432 \
POSTGRES_USER=jobsearch_test POSTGRES_PASSWORD=jobsearch_test POSTGRES_DB=jobsearch_test \
pnpm --filter @friendly-job-finder/api migrate:up

# On the Mac host (outside Docker), use the published port instead:
ALLOW_TEST_DB_TRUNCATE=1 \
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
set, re-checked on every run — so a plain `pnpm -r test` run against
whatever `.env` already has configured (your real dev database) fails
loudly instead of deleting anything. See that file and `.env.example`'s
"Postgres (tests)" section for the full reasoning.
