import type { Pool } from "pg";

// --------------------------------------------------------------------------
// THE ONE PLACE A TEST MAY TAKE A CHECK CONSTRAINT OFF applybot_jobs
// (ticket a7c7578).
//
// Several tests have to build a row the schema exists to make unwritable --
// that is the only way to show the CLAIM PREDICATE is load-bearing on its own
// rather than quietly decorative behind the constraint. Doing that means
// dropping the constraint, and dropping it means putting it back.
//
// THE BUG THIS MODULE EXISTS TO PREVENT, measured twice on this ticket.
// Both call sites used to re-add the constraint from a HARDCODED COPY of what
// the migration ought to say. That turns every one of them into a schema
// REPAIR: weaken a CHECK in the migration, and the first test to drop and
// restore it silently heals the mutant for every test that runs afterwards.
//
//   - In test/applybot-pause-resume.test.ts the heal was within the file, so
//     one expectation failed when run alone and passed inside the file.
//   - In test/applybot-crash-retry.test.ts it was WORSE, because it reaches
//     across files. Vitest orders by cached duration, slowest first;
//     crash-retry is ~15s and pause-resume ~4s, so crash-retry runs FIRST in
//     every warm full-suite run. Measured by the adversarial reviewer:
//     mutating CHECK #2 to a one-directional form and running
//     pause-resume alone kills it (4 failures), while running both files
//     with crash-retry forced first passes 61/61 -- THE MUTANT SURVIVES THE
//     REAL SUITE ORDER. A safety test that stops binding without saying so
//     is the one defect this ticket cannot tolerate.
//
// SO: the definition is read out of the live catalog BEFORE the drop and that
// exact text is restored. Whatever the migration actually says is what comes
// back -- including a wrong version, which then goes on failing the
// assertions that are supposed to catch it. There is no copy of the schema
// here to drift from it, which is the whole point of the module.
// --------------------------------------------------------------------------

const TABLE = "applybot_jobs";

/**
 * Drops the named CHECK constraints on `applybot_jobs`, runs `body`, and puts
 * them back byte-for-byte as they were -- whatever happens, and whatever they
 * said.
 *
 * `restoreRows` puts any row the body deliberately made illegal back on the
 * legal side BEFORE the constraints return. It runs in the `finally`, so it
 * happens even when the body throws, which matters more than it looks: a
 * restore left undone makes ADD CONSTRAINT fail, the constraint then stays
 * dropped for the rest of the run, and one failing test becomes a dozen
 * failures in tests that have nothing wrong with them. That is exactly what
 * test/applybot-pause-resume.test.ts did on its first run.
 */
export async function withoutApplybotJobChecks(
  pool: Pool,
  names: readonly string[],
  body: () => Promise<void>,
  restoreRows?: () => Promise<void>,
): Promise<void> {
  const definitions = new Map<string, string>();
  for (const name of names) {
    const found = await pool.query<{ def: string }>(
      `SELECT pg_get_constraintdef(con.oid) AS def
         FROM pg_constraint con
         JOIN pg_class rel ON rel.oid = con.conrelid
        WHERE con.conname = $1 AND rel.relname = $2 AND con.contype = 'c'`,
      [name, TABLE],
    );
    if (found.rows.length !== 1) {
      throw new Error(
        `withoutApplybotJobChecks: expected exactly one CHECK constraint named ${name} on ${TABLE}, found ${found.rows.length}. The migration has probably renamed or removed it -- fix the test's expectation, do not invent a definition here.`,
      );
    }
    definitions.set(name, found.rows[0].def);
    await pool.query(`ALTER TABLE ${TABLE} DROP CONSTRAINT ${name}`);
  }
  try {
    await body();
  } finally {
    try {
      await restoreRows?.();
    } finally {
      for (const name of names) {
        // pg_get_constraintdef returns the whole `CHECK (...)` clause, which
        // is exactly what ADD CONSTRAINT wants after the name.
        await pool.query(`ALTER TABLE ${TABLE} ADD CONSTRAINT ${name} ${definitions.get(name)}`);
      }
    }
  }
}
