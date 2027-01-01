import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { deleteApplication } from "../src/applications/delete.js";
import { SESSION_COOKIE_NAME } from "../src/auth/config.js";
import { generateToken, hashToken } from "../src/auth/tokens.js";
import { closePool, getPool } from "../src/db/client.js";
import {
  addStatusEvent,
  createAnonymousResumeUpload,
  createApplication,
  createSession,
  createUser,
  linkResumeToUser,
  listResumesForUser,
  recordPostingClick,
  saveJobScore,
} from "../src/db/queries.js";
import { truncateTestTables } from "./helpers/test-db-guard.js";

// --------------------------------------------------------------------------
// DELETE /applications/:id -- ticket 945e806.
//
// Runs against a REAL Postgres, migrated with apps/api's migrate:up -- same
// requirements and reasoning as test/applications.test.ts's header. It has to
// be real: the whole ticket is about WHAT A CASCADE REMOVES and what one
// foreign key deliberately does not, and neither is observable without the
// database that declares them.
//
// THREE CLAIMS THIS FILE EXISTS TO PIN:
//
//  1. ONLY THE OWNER. Another user's id cannot delete an application, and
//     "not yours" is answered identically to "does not exist".
//  2. THE CASCADE IS A DECISION, NOT AN ACCIDENT. The posting snapshot, the
//     per-resume scores, the whole status history and any tailored-resume
//     attempts go; so does a queued ApplyBot job. Written as an exact list,
//     and -- separately -- pinned against THE CATALOG, so a table added later
//     that quietly joins the cascade shows up here as a failing assertion
//     rather than as silently-deleted user data.
//
//     BOTH HALVES ARE NEEDED, and an earlier draft of this comment claimed
//     the first half alone did the job. It does not: a row-counting test
//     knows only about the tables it was written to count, so a seventh child
//     table would pass it in silence. The catalog assertion below is what
//     makes the claim true here; scripts/reset-user.ts's own guard makes a
//     wider version of it true for every table reachable from `users`.
//  3. THE ONE TABLE THAT MUST NOT CASCADE. `email_import_messages` keeps its
//     row and its verdict (the only thing here that cost real money) and gains
//     an `application_deleted_at` instant. The end-to-end proof that the next
//     scan therefore neither re-classifies nor re-offers it lives in
//     test/email-import.test.ts, where the mailbox and classifier doubles are.
// --------------------------------------------------------------------------

const pool = getPool();

beforeAll(async () => {
  try {
    await pool.query("SELECT 1 FROM applications LIMIT 0");
    await pool.query("SELECT 1 FROM email_import_messages LIMIT 0");
  } catch (err) {
    const host = process.env.POSTGRES_HOST ?? "localhost";
    const port = process.env.POSTGRES_PORT ?? "5432";
    const db = process.env.POSTGRES_DB ?? "(POSTGRES_DB unset)";
    throw new Error(
      `delete-application.test.ts needs a real, migrated Postgres. Checked ${host}:${port}/${db} and got: ${(err as Error).message}. Fix: run "pnpm --filter @friendly-job-finder/api migrate:up" against it -- see test/db.test.ts's header.`,
    );
  }
});

beforeEach(async () => {
  await truncateTestTables(pool, [
    "users",
    "applications",
    "status_events",
    "sessions",
    "resumes",
    "application_resume_scores",
    "application_postings",
    "tailored_resumes",
    "tailored_resume_score_ceilings",
    "applybot_jobs",
    "application_posting_clicks",
    "email_import_scans",
    "email_import_messages",
    "google_oauth_tokens",
  ]);
});

afterAll(async () => {
  await closePool();
});

/** A session plus the linked resume requireResume insists on -- the same
 * helper test/applications.test.ts uses, for the same reason: every route on
 * this surface is gated on both. */
async function signInAs(userId: string): Promise<string> {
  const token = generateToken();
  await createSession({
    userId,
    tokenHash: hashToken(token),
    expiresAt: new Date(Date.now() + 60_000),
  });
  await createAnonymousResumeUpload({
    correlationTokenHash: `test-resume-for-${userId}`,
    fileName: "resume.pdf",
    contentType: "application/pdf",
    fileBytes: Buffer.from("test resume bytes"),
  });
  await linkResumeToUser(`test-resume-for-${userId}`, userId);
  return token;
}

async function count(table: string, applicationId: string): Promise<number> {
  const result = await pool.query<{ n: string }>(
    `SELECT count(*)::text AS n FROM ${table} WHERE application_id = $1`,
    [applicationId],
  );
  return Number(result.rows[0].n);
}

/**
 * One application of this user's with a row in EVERY table that references
 * `applications`, so a delete has something to remove from each of them.
 *
 * Raw inserts for tailored_resumes and applybot_jobs on purpose: neither has
 * a query-layer creator this test could call (tailoring writes through its
 * own module, and the ApplyBot queue is behind a disabled feature flag), and
 * inventing one here would be testing a fixture rather than the schema.
 */
async function applicationWithEveryChildRow(
  userId: string,
): Promise<{ applicationId: string; resumeId: string; postingClickId: string }> {
  const application = await createApplication({
    userId,
    company: "Dropbox",
    role: "Staff Engineer",
    // A real job_url, so the posting-click row below has something to
    // capture (ticket 579a412: recordPostingClick refuses to record one
    // without it). This fixture is about every child table having a row,
    // not about the no-job_url case -- that is covered separately in
    // test/posting-clicks.test.ts.
    jobUrl: "https://jobs.example.com/dropbox/staff-engineer",
  });
  const resumes = await listResumesForUser(userId);
  const resumeId = resumes[0].id;

  await addStatusEvent({
    applicationId: application.id,
    status: "applied",
    source: "manual",
    rawNote: "applied by hand",
  });
  await saveJobScore(application.id, resumeId, {
    matchScore: 74,
    components: { skillsMatch: 74, experienceDepth: 74, domainFit: 74, keywordCoverage: 74 },
    rationale: "Good overlap.",
    levelFit: "well_matched",
    levelFitNote: "Level matches.",
    strengths: ["Postgres"],
    gaps: ["Kubernetes"],
  });
  await pool.query(
    "INSERT INTO application_postings (application_id, description) VALUES ($1, $2)",
    [application.id, "A job description snapshot."],
  );
  await pool.query(
    `INSERT INTO tailored_resumes
       (application_id, resume_id, origin, file_name, content_type, file_size, file_bytes)
     VALUES ($1, $2, 'uploaded', 'tailored.pdf', 'application/pdf', 7, $3)`,
    [application.id, resumeId, Buffer.from("tailored")],
  );
  // Ticket 6809999's ceiling cache, raw for the same reason as the two
  // above: its only writer is the score-projection route, which would mean
  // standing up a scoring client here to populate one row.
  await pool.query(
    `INSERT INTO tailored_resume_score_ceilings
       (application_id, resume_id, ceiling_score, offered_suggestions)
     VALUES ($1, $2, 78, '["an-invented-fingerprint"]'::jsonb)`,
    [application.id, resumeId],
  );
  await pool.query(
    `INSERT INTO applybot_jobs (user_id, application_id, status) VALUES ($1, $2, 'queued')`,
    [userId, application.id],
  );
  // Ticket 2533436, Part 1. Through the real write path, like
  // addStatusEvent/saveJobScore above.
  const click = await recordPostingClick(userId, application.id, "dashboard_row");
  if (!click.ok) {
    throw new Error(`expected recordPostingClick to succeed, got reason: ${click.reason}`);
  }

  return { applicationId: application.id, resumeId, postingClickId: click.click.id };
}

/** One examined, approved email-import message pointing at `applicationId`. */
async function approvedImportMessage(
  userId: string,
  applicationId: string,
  gmailMessageId = "gmail-1",
): Promise<string> {
  const scan = await pool.query<{ id: string }>(
    `INSERT INTO email_import_scans (user_id, window_start, window_end, lookback_days)
     VALUES ($1, now() - interval '90 days', now(), 90)
     RETURNING id::text AS id`,
    [userId],
  );
  const message = await pool.query<{ id: string }>(
    `INSERT INTO email_import_messages
       (user_id, scan_id, gmail_message_id, verdict, category, application_confidence,
        company, role, sender, sender_domain, received_at, application_id)
     VALUES ($1, $2, $3, 'application', 'application_confirmation', 95,
             'Dropbox', 'Staff Engineer', 'jobs@dropbox.example', 'dropbox.example',
             now() - interval '3 days', $4)
     RETURNING id::text AS id`,
    [userId, scan.rows[0].id, gmailMessageId, applicationId],
  );
  return message.rows[0].id;
}

describe("DELETE /applications/:id (ticket 945e806)", () => {
  it("pins every foreign key into `applications` and the ON DELETE action of each", async () => {
    // THE GUARD, not a description of one. The row-count test further down
    // proves what happens to the seven child tables that exist today
    // (application_posting_clicks added by ticket 2533436, Part 1); this
    // proves there are only seven, so an eighth added later cannot slip into
    // the cascade unnoticed -- which is the difference between "we tested the
    // cascade" and "the cascade cannot change without us hearing about it".
    //
    // 'c' is CASCADE and 'n' is SET NULL (pg_constraint.confdeltype). Every
    // one is deliberate, and the three 'n's are the same decision made three
    // times: migration 1798300000000 (ticket 945e806) on why destroying an
    // imported message's classifier VERDICT along with its application
    // turned delete into a paid-for loop, migration 1798500000000 (ticket
    // 904e7bc) on why destroying the record that the same email has already
    // MOVED a status would make the next scan apply the same rejection
    // again, and migration 1799100000000 (ticket 579a412) on why a recorded
    // click is evidence that cannot be reconstructed and should outlive the
    // application it points at.
    //
    // A new child table makes this fail with its own name in the diff, which
    // is the moment to decide whether its rows SHOULD go with an application
    // -- and to say so in the row-count test below -- rather than discovering
    // the answer from a user's missing data.
    const keys = await pool.query<{ fk: string; on_delete: string }>(
      `SELECT format('%s.%s', child.relname, att.attname) AS fk,
              con.confdeltype::text AS on_delete
         FROM pg_constraint con
         JOIN pg_class child ON child.oid = con.conrelid
         JOIN pg_attribute att
           ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
        WHERE con.contype = 'f'
          AND con.confrelid = 'applications'::regclass
        ORDER BY 1`,
    );

    expect(keys.rows).toEqual([
      // Ticket 579a412 (migration 1799100000000): was CASCADE under ticket
      // 2533436, Part 1's original reasoning (no recomputation cost, only
      // ever meaningful attached to the application). Nicole decided
      // otherwise -- a click is unrecoverable evidence, and should survive
      // the same way the two 'n's below do. Safe only because that same
      // migration made `posting_url` mandatory first; see its header for
      // why the FK alone would make this table's own CHECK reject the
      // delete outright.
      { fk: "application_posting_clicks.application_id", on_delete: "n" },
      { fk: "application_postings.application_id", on_delete: "c" },
      { fk: "application_resume_scores.application_id", on_delete: "c" },
      { fk: "applybot_jobs.application_id", on_delete: "c" },
      // Ticket 6aff263 (migration 1800000000000): which applications have
      // filled a form from a saved answer. CASCADE, and the easy call --
      // the row says "this application used that answer", so once the
      // application is gone the row is a count of nothing. What it must NOT
      // take with it is the saved ANSWER, which belongs to the user and not
      // to any application; that is a different key, into `users`, and
      // test/applybot-saved-answers.test.ts pins the asymmetry directly.
      { fk: "applybot_saved_answer_uses.application_id", on_delete: "c" },
      // THE THREE THAT MUST NOT CASCADE (tickets 945e806, 904e7bc, 579a412).
      { fk: "email_import_messages.application_id", on_delete: "n" },
      { fk: "email_import_messages.status_application_id", on_delete: "n" },
      { fk: "status_events.application_id", on_delete: "c" },
      // Ticket 6809999 (migration 1799400000000): the offered-edits ceiling
      // cache. CASCADE, and the easy call of the two -- it holds one
      // measured integer plus a hash per offered edit, all of it
      // re-derivable by re-opening the tailoring dialog, so there is no
      // unrecoverable evidence here of the kind that earned the three 'n's
      // above. (It sorts BEFORE `tailored_resumes` because `_` precedes `s`
      // in this ORDER BY.)
      { fk: "tailored_resume_score_ceilings.application_id", on_delete: "c" },
      { fk: "tailored_resumes.application_id", on_delete: "c" },
    ]);
  });

  it("401s without a session", async () => {
    const app = buildApp({ logger: false });
    const user = await createUser("no-session@example.com");
    const application = await createApplication({
      userId: user.id,
      company: "Toast",
      role: "Engineer",
    });

    const response = await app.inject({
      method: "DELETE",
      url: `/applications/${application.id}`,
    });

    expect(response.statusCode).toBe(401);
    // And it is still there.
    const left = await pool.query("SELECT 1 FROM applications WHERE id = $1", [application.id]);
    expect(left.rows).toHaveLength(1);
  });

  it("deletes one of the signed-in user's applications and answers 204 with no body", async () => {
    const app = buildApp({ logger: false });
    const user = await createUser("owner@example.com");
    const token = await signInAs(user.id);
    const keep = await createApplication({ userId: user.id, company: "Toast", role: "Engineer" });
    // An UNKNOWN-ROLE row, inserted directly: createApplication's input still
    // types `role` as a string, and this is exactly the shape of the rows
    // Nicole actually needs removed (ticket 7e57bb7 -- seven of her eight
    // Google rows have no title at all).
    const doomed = await pool.query<{ id: string }>(
      `INSERT INTO applications (user_id, company, role, origin)
       VALUES ($1, 'Google', NULL, 'email') RETURNING id::text AS id`,
      [user.id],
    );

    const response = await app.inject({
      method: "DELETE",
      url: `/applications/${doomed.rows[0].id}`,
      cookies: { [SESSION_COOKIE_NAME]: token },
    });

    expect(response.statusCode).toBe(204);
    expect(response.body).toBe("");

    const remaining = await pool.query<{ id: string }>(
      "SELECT id::text AS id FROM applications WHERE user_id = $1",
      [user.id],
    );
    expect(remaining.rows.map((row) => row.id)).toEqual([keep.id]);
  });

  it("refuses another user's application, and does not delete it", async () => {
    const app = buildApp({ logger: false });
    const owner = await createUser("victim@example.com");
    const attacker = await createUser("attacker@example.com");
    const attackerToken = await signInAs(attacker.id);
    const application = await createApplication({
      userId: owner.id,
      company: "Smartsheet",
      role: "Engineer",
    });

    const response = await app.inject({
      method: "DELETE",
      url: `/applications/${application.id}`,
      cookies: { [SESSION_COOKIE_NAME]: attackerToken },
    });

    // 404, worded exactly as it is for an id that does not exist at all:
    // never a signal that this id is real under someone else's account.
    expect(response.statusCode).toBe(404);
    expect(response.json()).toEqual({
      error: "application_not_found",
      message: "No application with that id exists for this account.",
    });

    const survivor = await pool.query("SELECT 1 FROM applications WHERE id = $1", [application.id]);
    expect(survivor.rows).toHaveLength(1);
  });

  it("answers the same 404 for an id that does not exist, and 400 for one that is not an id", async () => {
    const app = buildApp({ logger: false });
    const user = await createUser("nothing-there@example.com");
    const token = await signInAs(user.id);

    const missing = await app.inject({
      method: "DELETE",
      url: "/applications/00000000-0000-4000-8000-000000000000",
      cookies: { [SESSION_COOKIE_NAME]: token },
    });
    expect(missing.statusCode).toBe(404);
    expect(missing.json().error).toBe("application_not_found");

    const malformed = await app.inject({
      method: "DELETE",
      url: "/applications/not-a-uuid",
      cookies: { [SESSION_COOKIE_NAME]: token },
    });
    expect(malformed.statusCode).toBe(400);
    expect(malformed.json()).toEqual({
      error: "invalid_id",
      message: "id must be a valid application id.",
    });
  });

  it("deletes exactly these related rows with it -- the cascade, pinned", async () => {
    const app = buildApp({ logger: false });
    const user = await createUser("cascade@example.com");
    const token = await signInAs(user.id);
    const { applicationId, resumeId, postingClickId } = await applicationWithEveryChildRow(user.id);

    // Every child table has a row before the delete. Asserted, so a later
    // schema change that stops the fixture writing one cannot make the
    // after-counts below pass vacuously.
    expect(await count("status_events", applicationId)).toBe(1);
    expect(await count("application_resume_scores", applicationId)).toBe(1);
    expect(await count("application_postings", applicationId)).toBe(1);
    expect(await count("tailored_resumes", applicationId)).toBe(1);
    expect(await count("tailored_resume_score_ceilings", applicationId)).toBe(1);
    expect(await count("applybot_jobs", applicationId)).toBe(1);
    expect(await count("application_posting_clicks", applicationId)).toBe(1);

    const response = await app.inject({
      method: "DELETE",
      url: `/applications/${applicationId}`,
      cookies: { [SESSION_COOKIE_NAME]: token },
    });
    expect(response.statusCode).toBe(204);

    // GONE, all of it except the click log. This is ticket 945e806's
    // recorded CASCADE decision: a user deleting an application loses its
    // score history too, and that is what she is asking for.
    //
    // This list is exhaustive only because the catalog assertion at the top
    // of this describe says there are no other children -- on its own, this
    // test can only speak for the tables it names.
    expect(await count("status_events", applicationId)).toBe(0);
    expect(await count("application_resume_scores", applicationId)).toBe(0);
    expect(await count("application_postings", applicationId)).toBe(0);
    expect(await count("tailored_resumes", applicationId)).toBe(0);
    expect(await count("tailored_resume_score_ceilings", applicationId)).toBe(0);
    expect(await count("applybot_jobs", applicationId)).toBe(0);
    // `count` filters on `application_id = $1`, which is correctly 0 now --
    // the FK's SET NULL cleared exactly that column. That is NOT the same
    // claim as "the row is gone", which is why the row is also looked up by
    // its own id directly below (ticket 579a412's whole point: the click
    // outlives the application).
    expect(await count("application_posting_clicks", applicationId)).toBe(0);

    // SURVIVED (ticket 579a412): the click row itself, with its
    // application_id nulled by the FK and its posting_url intact -- the
    // evidence that the user clicked through to that posting is still
    // there, and still identifies the posting, after the application it
    // pointed at is gone.
    const survivingClick = await pool.query<{
      application_id: string | null;
      posting_url: string;
    }>(
      `SELECT application_id::text AS application_id, posting_url
         FROM application_posting_clicks WHERE id = $1`,
      [postingClickId],
    );
    expect(survivingClick.rows).toHaveLength(1);
    expect(survivingClick.rows[0].application_id).toBeNull();
    expect(survivingClick.rows[0].posting_url).toBe(
      "https://jobs.example.com/dropbox/staff-engineer",
    );

    // NOT GONE: the resume itself and the user. The cascade runs from the
    // application downward, never sideways into things the application
    // merely referenced.
    const resumes = await pool.query("SELECT 1 FROM resumes WHERE id = $1", [resumeId]);
    expect(resumes.rows).toHaveLength(1);
    const users = await pool.query("SELECT 1 FROM users WHERE id = $1", [user.id]);
    expect(users.rows).toHaveLength(1);
  });

  it("keeps the imported email's row and verdict, and marks it as having had its application deleted", async () => {
    const app = buildApp({ logger: false });
    const user = await createUser("import@example.com");
    const token = await signInAs(user.id);
    const application = await createApplication({
      userId: user.id,
      company: "Dropbox",
      role: "Staff Engineer",
      origin: "email",
    });
    const messageRowId = await approvedImportMessage(user.id, application.id);

    const response = await app.inject({
      method: "DELETE",
      url: `/applications/${application.id}`,
      cookies: { [SESSION_COOKIE_NAME]: token },
    });
    expect(response.statusCode).toBe(204);

    const row = await pool.query<{
      verdict: string;
      gmail_message_id: string;
      application_id: string | null;
      application_deleted_at: Date | null;
    }>(
      `SELECT verdict, gmail_message_id, application_id::text AS application_id,
              application_deleted_at
         FROM email_import_messages WHERE id = $1`,
      [messageRowId],
    );

    // THE ROW SURVIVED. Had this FK stayed ON DELETE CASCADE the row would
    // be gone, the Gmail id would look unexamined, and the next scan would
    // pay to classify that email a second time before offering it again.
    expect(row.rows).toHaveLength(1);
    // The verdict -- the only thing here that cost money -- is untouched.
    expect(row.rows[0].verdict).toBe("application");
    expect(row.rows[0].gmail_message_id).toBe("gmail-1");
    // The link is cleared (by the delete's own UPDATE -- see
    // markEmailImportMessagesApplicationDeleted on why it cannot wait for the
    // FK's SET NULL a statement later)...
    expect(row.rows[0].application_id).toBeNull();
    // ...and the delete recorded WHY it is null, which is the whole
    // difference between "never approved" and "approved, then removed".
    expect(row.rows[0].application_deleted_at).toBeInstanceOf(Date);
  });

  // Ticket 579a412: "A posting click must outlive the application it points
  // at." Measured during the 2533436 review that flipping the FK to SET
  // NULL alone made DELETE /applications/:id fail outright (23514 on
  // application_posting_clicks_identifies_something_check) for any click
  // whose posting_url was NULL -- so these tests assert the real DELETE
  // route against a real click, not just the schema in isolation.
  describe("posting clicks outlive the application (ticket 579a412)", () => {
    it("DELETE succeeds for an application with a posting click, and the click still identifies the posting afterward", async () => {
      const app = buildApp({ logger: false });
      const user = await createUser("click-survives@example.com");
      const token = await signInAs(user.id);
      const application = await createApplication({
        userId: user.id,
        company: "Toast",
        role: "Engineer",
        jobUrl: "https://jobs.example.com/toast/engineer",
      });
      const click = await recordPostingClick(user.id, application.id, "dashboard_row");
      if (!click.ok) {
        throw new Error(`expected recordPostingClick to succeed, got reason: ${click.reason}`);
      }

      // THE EXACT CASE the ticket measured breaking: this must be a 204,
      // not a 500 from the CHECK constraint.
      const response = await app.inject({
        method: "DELETE",
        url: `/applications/${application.id}`,
        cookies: { [SESSION_COOKIE_NAME]: token },
      });
      expect(response.statusCode).toBe(204);

      const row = await pool.query<{ application_id: string | null; posting_url: string }>(
        `SELECT application_id::text AS application_id, posting_url
           FROM application_posting_clicks WHERE id = $1`,
        [click.click.id],
      );
      expect(row.rows).toHaveLength(1);
      expect(row.rows[0].application_id).toBeNull();
      expect(row.rows[0].posting_url).toBe("https://jobs.example.com/toast/engineer");
    });

    it("DELETE succeeds and every click survives when an application has MULTIPLE recorded clicks", async () => {
      const app = buildApp({ logger: false });
      const user = await createUser("multi-click-survives@example.com");
      const token = await signInAs(user.id);
      const application = await createApplication({
        userId: user.id,
        company: "Toast",
        role: "Engineer",
        jobUrl: "https://jobs.example.com/toast/engineer",
      });
      const first = await recordPostingClick(user.id, application.id, "dashboard_row");
      const second = await recordPostingClick(user.id, application.id, "dashboard_row");
      if (!first.ok || !second.ok) {
        throw new Error("expected both recordPostingClick calls to succeed");
      }

      const response = await app.inject({
        method: "DELETE",
        url: `/applications/${application.id}`,
        cookies: { [SESSION_COOKIE_NAME]: token },
      });
      expect(response.statusCode).toBe(204);

      const rows = await pool.query<{ id: string; application_id: string | null }>(
        `SELECT id, application_id::text AS application_id FROM application_posting_clicks
           WHERE id = ANY ($1::bigint[])`,
        [[first.click.id, second.click.id]],
      );
      expect(rows.rows).toHaveLength(2);
      for (const row of rows.rows) {
        expect(row.application_id).toBeNull();
      }
    });

    it("a click row that would identify nothing cannot be created, even bypassing the API", async () => {
      // The CHECK (application_posting_clicks_identifies_something_check)
      // is still in place, but since ticket 579a412 made `posting_url`
      // mandatory, a row with neither identifier is rejected by the NOT
      // NULL constraint before the CHECK is ever reached -- this asserts
      // the rejection happens, not which constraint's name appears in the
      // error, since either is a correct refusal.
      const user = await createUser("click-identifies-nothing@example.com");
      const application = await createApplication({
        userId: user.id,
        company: "Toast",
        role: "Engineer",
        jobUrl: "https://jobs.example.com/toast/engineer",
      });

      await expect(
        pool.query(
          `INSERT INTO application_posting_clicks (user_id, application_id, posting_url, surface)
           VALUES ($1, NULL, NULL, 'dashboard_row')`,
          [user.id],
        ),
      ).rejects.toThrow(/null value in column "posting_url"/);

      // Sanity: the application's own click (with a real posting_url) is
      // unaffected and still insertable.
      const result = await recordPostingClick(user.id, application.id, "dashboard_row");
      expect(result.ok).toBe(true);
    });
  });

  it("reports how many imported messages it marked, and marks none for an application nothing imported", async () => {
    const user = await createUser("counts@example.com");
    const typed = await createApplication({ userId: user.id, company: "Toast", role: "Engineer" });
    const imported = await createApplication({
      userId: user.id,
      company: "Dropbox",
      role: "Staff Engineer",
      origin: "email",
    });
    await approvedImportMessage(user.id, imported.id, "gmail-imported");

    await expect(deleteApplication(user.id, typed.id)).resolves.toEqual({
      ok: true,
      importMessagesMarked: 0,
    });
    await expect(deleteApplication(user.id, imported.id)).resolves.toEqual({
      ok: true,
      importMessagesMarked: 1,
    });
  });

  it("leaves another user's identically-named application and its import record alone", async () => {
    const mine = await createUser("mine@example.com");
    const theirs = await createUser("theirs@example.com");
    const myApplication = await createApplication({
      userId: mine.id,
      company: "Dropbox",
      role: "Staff Engineer",
      origin: "email",
    });
    const theirApplication = await createApplication({
      userId: theirs.id,
      company: "Dropbox",
      role: "Staff Engineer",
      origin: "email",
    });
    const myMessage = await approvedImportMessage(mine.id, myApplication.id, "gmail-mine");
    const theirMessage = await approvedImportMessage(
      theirs.id,
      theirApplication.id,
      "gmail-theirs",
    );

    await expect(deleteApplication(mine.id, myApplication.id)).resolves.toEqual({
      ok: true,
      importMessagesMarked: 1,
    });

    const rows = await pool.query<{ id: string; application_deleted_at: Date | null }>(
      `SELECT id::text AS id, application_deleted_at FROM email_import_messages
        WHERE id = ANY ($1::uuid[]) ORDER BY gmail_message_id`,
      [[myMessage, theirMessage]],
    );
    const byId = new Map(rows.rows.map((row) => [row.id, row.application_deleted_at]));
    expect(byId.get(myMessage)).toBeInstanceOf(Date);
    expect(byId.get(theirMessage)).toBeNull();

    const theirsLeft = await pool.query("SELECT 1 FROM applications WHERE id = $1", [
      theirApplication.id,
    ]);
    expect(theirsLeft.rows).toHaveLength(1);
  });
});
