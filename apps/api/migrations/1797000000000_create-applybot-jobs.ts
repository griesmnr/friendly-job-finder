import type { ColumnDefinitions, MigrationBuilder } from "node-pg-migrate";

export const shorthands: ColumnDefinitions | undefined = undefined;

/**
 * applybot_jobs: the ApplyBot job queue (ticket fb67794, epic 7dfa30b).
 * One row per "apply to this job" request. Postgres IS the queue -- no
 * RabbitMQ (decided mid-ticket: a friends-scale app on a cheap Railway
 * deploy should not run and pay for a separate broker). Enqueue is an
 * INSERT; a worker claims the oldest eligible row with
 * `SELECT ... FOR UPDATE SKIP LOCKED` (src/applybot/jobs.ts), so more than
 * one worker process can poll this table safely.
 *
 * This ticket is a walking skeleton: a claimed job only opens the
 * application's job_url in an isolated browser context and records where
 * it landed (see `result` below).
 *
 * COLUMNS:
 *
 *  - user_id / application_id: FKs, ON DELETE CASCADE. The enqueue query
 *    only inserts when the application belongs to that user, so the pair
 *    is always consistent; the claim query re-checks it when it reads
 *    job_url.
 *
 *  - status: text CHECK 'queued' | 'running' | 'succeeded' | 'failed'
 *    (text + CHECK rather than an enum, same reasoning as
 *    search_runs.triggered_by).
 *
 *  - created_at / started_at / finished_at: lifecycle timestamps. The
 *    table CHECK below keeps them consistent with status.
 *
 *  - result: jsonb, set on success (final URL, page title, HTTP status --
 *    see ApplyJobResult in src/applybot/jobs.ts). error: text, set on
 *    failure.
 *
 * INDEXES, and the two invariants they enforce:
 *
 *  - UNIQUE (user_id) WHERE status = 'running': at most ONE running job
 *    per user, enforced by the database rather than by worker code. This
 *    is what makes the queue per-user: a user with ten queued jobs
 *    occupies one worker slot, not ten, and other users' jobs are claimed
 *    around them. It also matches the epic's UX ("Apply with ApplyBot"
 *    when that user's bot is free, "Add to ApplyBot queue" when busy).
 *
 *  - UNIQUE (application_id) WHERE status IN ('queued', 'running'): an
 *    application cannot be queued twice at once, so a double click cannot
 *    become a double application.
 *
 *  - (created_at) WHERE status = 'queued': the claim query's scan.
 */
const STATUSES = ["queued", "running", "succeeded", "failed"] as const;

export async function up(pgm: MigrationBuilder): Promise<void> {
  pgm.createTable(
    "applybot_jobs",
    {
      id: {
        type: "uuid",
        primaryKey: true,
        default: pgm.func("gen_random_uuid()"),
      },
      user_id: {
        type: "uuid",
        notNull: true,
        references: "users",
        onDelete: "CASCADE",
      },
      application_id: {
        type: "uuid",
        notNull: true,
        references: "applications",
        onDelete: "CASCADE",
      },
      status: {
        type: "text",
        notNull: true,
        default: "queued",
        check: `status IN (${STATUSES.map((status) => `'${status}'`).join(", ")})`,
      },
      created_at: {
        type: "timestamptz",
        notNull: true,
        default: pgm.func("now()"),
      },
      started_at: { type: "timestamptz" },
      finished_at: { type: "timestamptz" },
      result: { type: "jsonb" },
      error: { type: "text" },
    },
    {
      constraints: {
        check: [
          "status = 'queued' OR started_at IS NOT NULL",
          "(status IN ('succeeded', 'failed')) = (finished_at IS NOT NULL)",
          "status <> 'failed' OR error IS NOT NULL",
        ],
      },
    },
  );

  pgm.createIndex("applybot_jobs", "user_id", {
    name: "applybot_jobs_one_running_per_user",
    unique: true,
    where: "status = 'running'",
  });
  pgm.createIndex("applybot_jobs", "application_id", {
    name: "applybot_jobs_one_active_per_application",
    unique: true,
    where: "status IN ('queued', 'running')",
  });
  pgm.createIndex("applybot_jobs", "created_at", {
    name: "applybot_jobs_queued_by_age",
    where: "status = 'queued'",
  });
}

export async function down(pgm: MigrationBuilder): Promise<void> {
  pgm.dropTable("applybot_jobs");
}
