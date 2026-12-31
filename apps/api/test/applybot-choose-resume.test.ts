import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  RESUME_CHOICE_QUESTION_TEXT,
  answerApplyJobQuestions,
  claimNextApplyJob,
  enqueueApplyJob,
  listApplyJobQuestions,
  pauseApplyJobForQuestions,
} from "../src/applybot/jobs.js";
import {
  TAILORED_RESUME_OPTION_VALUE_PREFIX,
  chooseResume,
  resumeChoiceFor,
} from "../src/applybot/submission/index.js";
import { closePool, getPool } from "../src/db/client.js";
import {
  createAnonymousResumeUpload,
  createApplication,
  createUser,
  insertCurrentTailoredResume,
  linkResumeToUser,
  saveJobScore,
  setSelectedResumesForScoring,
} from "../src/db/queries.js";
import type { Resume } from "../src/db/types.js";
import { truncateTestTables } from "./helpers/test-db-guard.js";

// --------------------------------------------------------------------------
// `chooseResume` (ticket 0c08b43), against a REAL Postgres.
//
// THE DEFECT THIS FILE IS THE REGRESSION TEST FOR: `chooseResume` offered
// the user's BASE resumes only -- it never read `tailored_resumes` at all --
// so the one document built for a posting was invisible at the one moment it
// is most useful, and a user with exactly one base resume was never asked at
// all because the `resumes.length === 1` early return fired before anything
// tailored was considered.
//
// Nicole's two decisions on the ticket, both exercised below:
//   1. The tailored option carries the stored offered-edits CEILING,
//      labelled as a PROJECTED match -- so it no longer reads as the only
//      unscored and therefore worst-looking choice.
//   2. The highest score is marked as the recommendation, tailored or not --
//      knowingly comparing a ceiling with measured scores.
//
// And the two consequences the ticket names as requirements rather than edge
// cases, each with its own case here: a NULL ceiling can never win, and a
// tie between a ceiling and a measurement resolves to the measurement.
//
// PRIVACY: every fixture here is invented. No resume name, file name, byte
// or score below comes from a real document.
// --------------------------------------------------------------------------

const pool = getPool();

beforeAll(async () => {
  try {
    await pool.query("SELECT 1 FROM tailored_resumes LIMIT 0");
  } catch (err) {
    const host = process.env.POSTGRES_HOST ?? "localhost";
    const port = process.env.POSTGRES_PORT ?? "5432";
    const db = process.env.POSTGRES_DB ?? "(POSTGRES_DB unset)";
    throw new Error(
      `applybot-choose-resume.test.ts needs a real, migrated Postgres (tailored_resumes table). Checked ${host}:${port}/${db} and got: ${(err as Error).message}. Fix: run "pnpm --filter @friendly-job-finder/api migrate:up" against it -- see test/db.test.ts's header.`,
    );
  }
});

beforeEach(async () => {
  await truncateTestTables(pool, [
    "users",
    "resumes",
    "applications",
    "application_resume_scores",
    "tailored_resumes",
    "tailored_resume_score_ceilings",
    "applybot_jobs",
    "applybot_job_questions",
  ]);
});

afterAll(async () => {
  await closePool();
});

/** A linked, named resume for this user. Invented bytes. */
async function linkedResume(userId: string, name: string): Promise<Resume> {
  const correlationTokenHash = `choose-resume-test-${randomUUID()}`;
  const created = await createAnonymousResumeUpload({
    correlationTokenHash,
    fileName: `${name}.pdf`,
    contentType: "application/pdf",
    fileBytes: Buffer.from("%PDF-1.4 invented fixture"),
    name,
  });
  expect(await linkResumeToUser(correlationTokenHash, userId)).toBe(true);
  return created;
}

/** Everything `saveJobScore` requires, around the one field these tests care
 * about. The components weight out to the stated total only incidentally --
 * no assertion here reads them. */
function scoreOf(matchScore: number) {
  return {
    matchScore,
    components: { skillsMatch: 50, experienceDepth: 50, domainFit: 50, keywordCoverage: 50 },
    rationale: "Invented fixture rationale.",
    levelFit: "well_matched" as const,
    levelFitNote: "Invented fixture note.",
    strengths: ["TypeScript"],
    gaps: ["Rust"],
  };
}

/** A current tailored attempt for (application, resume), with or without a
 * stored offered-edits ceiling. */
async function tailoredAttempt(options: {
  userId: string;
  applicationId: string;
  resumeId: string;
  ceiling: number | null;
}): Promise<{ id: string }> {
  const row = await insertCurrentTailoredResume({
    userId: options.userId,
    applicationId: options.applicationId,
    resumeId: options.resumeId,
    origin: "generated",
    fileName: "tailored.docx",
    contentType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    fileBytes: Buffer.from("PK invented docx fixture"),
    approvedChanges: null,
    offeredEditsCeilingScore: options.ceiling,
  });
  if (row === null) throw new Error("fixture: insertCurrentTailoredResume returned null");
  return row;
}

/**
 * A `ResumeChoiceContext` for a user/application pair, with a job id that
 * matches no applybot_jobs row -- which is the point. TICKET 988c9c9 gave
 * `chooseResume` the JOB rather than the pair, so every case in this file
 * now has to say which job it is asking about; a random uuid means "a job
 * with no answered questions", i.e. exactly the behaviour every assertion
 * below was written against. The answered cases build real rows instead.
 */
function jobFor(userId: string, applicationId: string) {
  return { id: randomUUID(), userId, applicationId };
}

/** Invented. The bytes, name and type of a tailored fixture never come from
 * a real document (this file's PRIVACY note). */
const TAILORED_FILE = {
  fileName: "tailored.docx",
  contentType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
};

function optionsOf(choice: Awaited<ReturnType<typeof chooseResume>>) {
  if (choice.kind !== "ask") throw new Error(`expected an ask, got ${choice.kind}`);
  return (choice.question.options ?? []).map((option) => option.label);
}

describe("chooseResume with no tailored resume -- PINNED (recommendation added by f895ad5)", () => {
  it("still uses the only base resume without asking", async () => {
    const user = await createUser("one-base-no-tailored@example.com");
    const only = await linkedResume(user.id, "Only Resume");
    const application = await createApplication({
      userId: user.id,
      company: "Invented Co",
      role: "Engineer",
    });

    const choice = await chooseResume(jobFor(user.id, application.id));
    expect(choice.kind).toBe("chosen");
    expect(choice.kind === "chosen" && choice.resume.resumeId).toBe(only.id);
    expect(choice.kind === "chosen" && choice.resume.fileName).toBe("Only Resume.pdf");
  });

  it("asks with the options, labels and order it shipped with before 0c08b43 -- SUPERSEDED BY f895ad5: the highest-scoring option is now marked here too, on Nicole's instruction for consistency across every resume question", async () => {
    const user = await createUser("two-base-no-tailored@example.com");
    // Newest upload first is `listResumesForUser`'s order, so "Second" leads.
    const first = await linkedResume(user.id, "First Upload");
    const second = await linkedResume(user.id, "Second Upload");
    expect((await setSelectedResumesForScoring(user.id, [first.id, second.id])).ok).toBe(true);
    const application = await createApplication({
      userId: user.id,
      company: "Invented Co",
      role: "Engineer",
    });
    await saveJobScore(application.id, first.id, scoreOf(71));
    await saveJobScore(application.id, second.id, scoreOf(35));

    const choice = await chooseResume(jobFor(user.id, application.id));
    expect(choice.kind).toBe("ask");
    // Before f895ad5 this pinned the OPPOSITE: the whole option list with
    // NOTHING marked, because a recommendation appeared only once a
    // projection joined the list. Nicole's instruction ("mark the best one
    // there too") widened `0c08b43`'s decision -- every resume question now
    // gets a recommendation, tailored or not. Options, labels and order are
    // otherwise exactly what shipped before: still no "Tailored" option,
    // still newest-upload-first.
    expect(choice.kind === "ask" && choice.question.options).toEqual([
      { value: second.id, label: "Second Upload (match 35)" },
      { value: first.id, label: "First Upload (match 71) -- highest score, recommended" },
    ]);
    expect(JSON.stringify(choice)).not.toContain("Tailored");
  });

  it("has nothing to attach when the user has no resumes at all", async () => {
    const user = await createUser("no-resumes@example.com");
    const application = await createApplication({
      userId: user.id,
      company: "Invented Co",
      role: "Engineer",
    });
    expect(await chooseResume(jobFor(user.id, application.id))).toEqual({ kind: "none" });
  });

  it("f895ad5: marks nothing when neither base resume carries a score -- a null is still never a candidate, with no tailored option in the mix to compare against", async () => {
    // This combination -- no tailored attempt AND no measured score on
    // either base resume -- could not happen through this branch before
    // f895ad5: the old code returned `askWith(baseOptions, null)` directly,
    // never calling `recommendedOptionValue` at all when there was no
    // tailored option. Now that it does, this path needs its own pin.
    const user = await createUser("two-base-no-tailored-no-scores@example.com");
    const first = await linkedResume(user.id, "First Upload");
    const second = await linkedResume(user.id, "Second Upload");
    // Nothing checked for scoring, so neither has a measured score.
    expect((await setSelectedResumesForScoring(user.id, [])).ok).toBe(true);
    const application = await createApplication({
      userId: user.id,
      company: "Invented Co",
      role: "Engineer",
    });

    const choice = await chooseResume(jobFor(user.id, application.id));
    expect(choice.kind).toBe("ask");
    expect(choice.kind === "ask" && choice.question.options).toEqual([
      { value: second.id, label: "Second Upload" },
      { value: first.id, label: "First Upload" },
    ]);
    expect(JSON.stringify(choice)).not.toContain("recommended");
  });
});

describe("chooseResume with a tailored resume (ticket 0c08b43)", () => {
  it("offers it, FIRST, labelled with the stored ceiling as a PROJECTED match -- and recommends it when it scores highest", async () => {
    const user = await createUser("tailored-scored@example.com");
    const weaker = await linkedResume(user.id, "Weaker Base");
    const stronger = await linkedResume(user.id, "Stronger Base");
    expect((await setSelectedResumesForScoring(user.id, [weaker.id, stronger.id])).ok).toBe(true);
    const application = await createApplication({
      userId: user.id,
      company: "Invented Co",
      role: "Backend Engineer",
    });
    await saveJobScore(application.id, weaker.id, scoreOf(35));
    await saveJobScore(application.id, stronger.id, scoreOf(71));
    const tailored = await tailoredAttempt({
      userId: user.id,
      applicationId: application.id,
      resumeId: stronger.id,
      ceiling: 88,
    });

    const choice = await chooseResume(jobFor(user.id, application.id));
    expect(choice.kind).toBe("ask");
    expect(choice.kind === "ask" && choice.question.options).toEqual([
      {
        value: `${TAILORED_RESUME_OPTION_VALUE_PREFIX}${tailored.id}`,
        label:
          'Tailored for this job, from "Stronger Base" (projected match 88) -- highest score, recommended',
      },
      { value: stronger.id, label: "Stronger Base (match 71)" },
      { value: weaker.id, label: "Weaker Base (match 35)" },
    ]);
  });

  it("never calls the ceiling a plain `match` -- the column comment's honesty requirement", async () => {
    const user = await createUser("projection-wording@example.com");
    const base = await linkedResume(user.id, "Base");
    const application = await createApplication({
      userId: user.id,
      company: "Invented Co",
      role: "Engineer",
    });
    const tailored = await tailoredAttempt({
      userId: user.id,
      applicationId: application.id,
      resumeId: base.id,
      ceiling: 90,
    });

    const labels = optionsOf(await chooseResume(jobFor(user.id, application.id)));
    const tailoredLabel = labels.find((label) => label.startsWith("Tailored"));
    expect(tailoredLabel).toContain("projected match 90");
    // `(match 90)` is the label shape a MEASURED score gets. The ceiling
    // must never wear it: that is the one thing
    // offered_edits_ceiling_score's column comment asks of this consumer.
    expect(tailoredLabel).not.toContain("(match 90)");
    expect(labels).toContain("Base");
    expect(tailored.id.length).toBeGreaterThan(0);
  });

  it("ASKS when there is exactly one base resume -- the early return no longer fires past a tailored attempt", async () => {
    const user = await createUser("one-base-plus-tailored@example.com");
    const only = await linkedResume(user.id, "Only Resume");
    expect((await setSelectedResumesForScoring(user.id, [only.id])).ok).toBe(true);
    const application = await createApplication({
      userId: user.id,
      company: "Invented Co",
      role: "Engineer",
    });
    await saveJobScore(application.id, only.id, scoreOf(40));
    const tailored = await tailoredAttempt({
      userId: user.id,
      applicationId: application.id,
      resumeId: only.id,
      ceiling: 65,
    });

    const choice = await chooseResume(jobFor(user.id, application.id));
    // Before 0c08b43 this was `{ kind: "chosen" }` on the generic file, with
    // no question asked at all.
    expect(choice.kind).toBe("ask");
    expect(choice.kind === "ask" && choice.question.options).toEqual([
      {
        value: `${TAILORED_RESUME_OPTION_VALUE_PREFIX}${tailored.id}`,
        label:
          'Tailored for this job, from "Only Resume" (projected match 65) -- highest score, recommended',
      },
      { value: only.id, label: "Only Resume (match 40)" },
    ]);
  });

  it("offers only the CURRENT attempt when an application has been tailored twice", async () => {
    const user = await createUser("superseded@example.com");
    const base = await linkedResume(user.id, "Base");
    const other = await linkedResume(user.id, "Other");
    const application = await createApplication({
      userId: user.id,
      company: "Invented Co",
      role: "Engineer",
    });
    const superseded = await tailoredAttempt({
      userId: user.id,
      applicationId: application.id,
      resumeId: base.id,
      ceiling: 50,
    });
    const current = await tailoredAttempt({
      userId: user.id,
      applicationId: application.id,
      resumeId: other.id,
      ceiling: 60,
    });

    expect(superseded.id).not.toBe(current.id);
    const labels = optionsOf(await chooseResume(jobFor(user.id, application.id)));
    // The superseded attempt is not an option at all -- neither its ceiling
    // nor its provenance appears.
    expect(labels).toEqual([
      'Tailored for this job, from "Other" (projected match 60) -- highest score, recommended',
      "Other",
      "Base",
    ]);
  });

  it("does not leak another user's tailored attempt", async () => {
    const alice = await createUser("alice-choose@example.com");
    const bob = await createUser("bob-choose@example.com");
    const aliceBase = await linkedResume(alice.id, "Alice Base");
    await linkedResume(bob.id, "Bob Base");
    await linkedResume(bob.id, "Bob Second");
    const aliceApplication = await createApplication({
      userId: alice.id,
      company: "Invented Co",
      role: "Engineer",
    });
    await tailoredAttempt({
      userId: alice.id,
      applicationId: aliceApplication.id,
      resumeId: aliceBase.id,
      ceiling: 99,
    });

    // Bob asking about Alice's application sees only his own files and no
    // tailored option at all.
    const labels = optionsOf(await chooseResume(jobFor(bob.id, aliceApplication.id)));
    expect(labels).toEqual(["Bob Second", "Bob Base"]);
  });
});

describe("the null ceiling and the tie rule -- named requirements on ticket 0c08b43", () => {
  it("lists a tailored resume with NO stored ceiling first, says the projection was not recorded, and never recommends it", async () => {
    // Nicole's live shape: four tailored rows predating 6809999, all with
    // nothing stored.
    const user = await createUser("null-ceiling@example.com");
    const weaker = await linkedResume(user.id, "Weaker Base");
    const stronger = await linkedResume(user.id, "Stronger Base");
    expect((await setSelectedResumesForScoring(user.id, [weaker.id, stronger.id])).ok).toBe(true);
    const application = await createApplication({
      userId: user.id,
      company: "Invented Co",
      role: "Engineer",
    });
    await saveJobScore(application.id, weaker.id, scoreOf(35));
    await saveJobScore(application.id, stronger.id, scoreOf(71));
    const tailored = await tailoredAttempt({
      userId: user.id,
      applicationId: application.id,
      resumeId: stronger.id,
      ceiling: null,
    });

    const choice = await chooseResume(jobFor(user.id, application.id));
    expect(choice.kind === "ask" && choice.question.options).toEqual([
      {
        value: `${TAILORED_RESUME_OPTION_VALUE_PREFIX}${tailored.id}`,
        label: 'Tailored for this job, from "Stronger Base" (projected match not recorded)',
      },
      { value: stronger.id, label: "Stronger Base (match 71) -- highest score, recommended" },
      { value: weaker.id, label: "Weaker Base (match 35)" },
    ]);
  });

  it("recommends NOTHING when no option carries a score at all -- a null is never a candidate", async () => {
    const user = await createUser("nothing-scored@example.com");
    const first = await linkedResume(user.id, "First");
    await linkedResume(user.id, "Second");
    // Nothing checked for scoring, so no base resume has a measured score,
    // and the tailored attempt has no ceiling either. A `null` coerced to 0
    // or to Infinity would still produce a winner here; nothing wins.
    expect((await setSelectedResumesForScoring(user.id, [])).ok).toBe(true);
    const application = await createApplication({
      userId: user.id,
      company: "Invented Co",
      role: "Engineer",
    });
    await tailoredAttempt({
      userId: user.id,
      applicationId: application.id,
      resumeId: first.id,
      ceiling: null,
    });

    const labels = optionsOf(await chooseResume(jobFor(user.id, application.id)));
    expect(labels).toEqual([
      'Tailored for this job, from "First" (projected match not recorded)',
      "Second",
      "First",
    ]);
    expect(labels.join("|")).not.toContain("recommended");
  });

  it("gives a TIE to the measured score, not to the ceiling", async () => {
    const user = await createUser("tie@example.com");
    const base = await linkedResume(user.id, "Base");
    expect((await setSelectedResumesForScoring(user.id, [base.id])).ok).toBe(true);
    const application = await createApplication({
      userId: user.id,
      company: "Invented Co",
      role: "Engineer",
    });
    await saveJobScore(application.id, base.id, scoreOf(77));
    await tailoredAttempt({
      userId: user.id,
      applicationId: application.id,
      resumeId: base.id,
      ceiling: 77,
    });

    const labels = optionsOf(await chooseResume(jobFor(user.id, application.id)));
    expect(labels).toEqual([
      'Tailored for this job, from "Base" (projected match 77)',
      "Base (match 77) -- highest score, recommended",
    ]);
  });

  it("one point above the tie, the ceiling DOES win -- so the tie case above is the rule and not a refusal to ever prefer a projection", async () => {
    const user = await createUser("one-above-tie@example.com");
    const base = await linkedResume(user.id, "Base");
    expect((await setSelectedResumesForScoring(user.id, [base.id])).ok).toBe(true);
    const application = await createApplication({
      userId: user.id,
      company: "Invented Co",
      role: "Engineer",
    });
    await saveJobScore(application.id, base.id, scoreOf(77));
    await tailoredAttempt({
      userId: user.id,
      applicationId: application.id,
      resumeId: base.id,
      ceiling: 78,
    });

    const labels = optionsOf(await chooseResume(jobFor(user.id, application.id)));
    expect(labels[0]).toBe(
      'Tailored for this job, from "Base" (projected match 78) -- highest score, recommended',
    );
    expect(labels[1]).toBe("Base (match 77)");
  });
});

describe("resumeChoiceFor -- the rule itself, without a database", () => {
  const base = (id: string, name: string) => ({
    id,
    name,
    fileName: `${name}.pdf`,
    contentType: "application/pdf",
  });

  it("breaks a base-vs-base tie by list order (newest upload first), leaving the display order alone", () => {
    const choice = resumeChoiceFor({
      resumes: [base("newer", "Newer"), base("older", "Older")],
      scores: [
        { resumeId: "newer", matchScore: 60 },
        { resumeId: "older", matchScore: 60 },
      ],
      tailored: { id: "t1", resumeId: "newer", ...TAILORED_FILE, offeredEditsCeilingScore: 10 },
    });
    expect(choice.kind === "ask" && choice.question.options).toEqual([
      { value: "tailored:t1", label: 'Tailored for this job, from "Newer" (projected match 10)' },
      { value: "newer", label: "Newer (match 60) -- highest score, recommended" },
      { value: "older", label: "Older (match 60)" },
    ]);
  });

  it("treats a ZERO score as a real score and an absent one as absent", () => {
    // 0 is a score a resume can genuinely have, which is exactly why a null
    // must not be coerced to it: here the only scored option scores 0 and is
    // still the recommendation, while the unscored one is not.
    const choice = resumeChoiceFor({
      resumes: [base("scored", "Scored Zero"), base("unscored", "Unscored")],
      scores: [{ resumeId: "scored", matchScore: 0 }],
      tailored: { id: "t1", resumeId: "scored", ...TAILORED_FILE, offeredEditsCeilingScore: null },
    });
    expect(choice.kind === "ask" && choice.question.options).toEqual([
      {
        value: "tailored:t1",
        label: 'Tailored for this job, from "Scored Zero" (projected match not recorded)',
      },
      { value: "scored", label: "Scored Zero (match 0) -- highest score, recommended" },
      { value: "unscored", label: "Unscored" },
    ]);
  });

  it("drops the provenance clause rather than rendering `from null` if the base row is somehow missing", () => {
    const choice = resumeChoiceFor({
      resumes: [base("present", "Present")],
      scores: undefined,
      tailored: { id: "t1", resumeId: "absent", ...TAILORED_FILE, offeredEditsCeilingScore: 42 },
    });
    expect(choice.kind === "ask" && choice.question.options?.[0]).toEqual({
      value: "tailored:t1",
      label: "Tailored for this job (projected match 42) -- highest score, recommended",
    });
  });

  it("f895ad5: recommends the highest-scoring base resume even with no tailored attempt in the mix", () => {
    // This is the two-line flip the ticket makes: before f895ad5 this exact
    // input returned the same options with NOTHING marked, because the
    // `tailored === null` branch never called `recommendedOptionValue` at
    // all. Nicole's reason is consistency across every resume question,
    // tailored or not.
    const choice = resumeChoiceFor({
      resumes: [base("newer", "Newer"), base("older", "Older")],
      scores: [
        { resumeId: "newer", matchScore: 35 },
        { resumeId: "older", matchScore: 71 },
      ],
      tailored: null,
    });
    expect(choice.kind === "ask" && choice.question.options).toEqual([
      { value: "newer", label: "Newer (match 35)" },
      { value: "older", label: "Older (match 71) -- highest score, recommended" },
    ]);
  });

  it("f895ad5: a base-vs-base tie with no tailored attempt still breaks to list order (newest upload first)", () => {
    const choice = resumeChoiceFor({
      resumes: [base("newer", "Newer"), base("older", "Older")],
      scores: [
        { resumeId: "newer", matchScore: 60 },
        { resumeId: "older", matchScore: 60 },
      ],
      tailored: null,
    });
    expect(choice.kind === "ask" && choice.question.options).toEqual([
      { value: "newer", label: "Newer (match 60) -- highest score, recommended" },
      { value: "older", label: "Older (match 60)" },
    ]);
  });

  // ----------------------------------------------------------------------
  // STRENGTHENED, ticket f895ad5: "nothing marked when no option carries a
  // score at all" used to be pinned by exactly ONE test
  // ("recommends NOTHING when no option carries a score at all", above),
  // which only ever exercised the branch WITH a tailored attempt present
  // (ceiling null) alongside two unscored bases. That single shape leaves
  // real mutants uncaught: every score in that fixture is null, so the loop
  // in `recommendedOptionValue` takes its `continue` branch on every
  // iteration and the `best === null || score > best.score` comparison
  // line is never reached at all -- a mutant swapping that `continue` for a
  // `break`, for instance, produces the identical `null` result on that one
  // fixture and would survive. These add: the newly-reachable path with NO
  // tailored attempt at all (impossible to hit this branch before f895ad5),
  // a case with three options instead of two (measured, f895ad5 review: no
  // positional mutant needs it -- every positional mutant is already killed
  // by a two-option fixture elsewhere in this file; this one is killed here
  // only by the null-coercion and display-order mutants, which those same
  // two-option fixtures also kill. Kept for the shape, not for a unique
  // kill), and a case where `scores` explicitly lists a `null` `matchScore`
  // (as opposed to the resume being absent from `scores` entirely) so both
  // ways of producing "no measured score" are covered.
  // ----------------------------------------------------------------------

  it("f895ad5: recommends nothing when every base resume is unscored and there is no tailored attempt either", () => {
    const choice = resumeChoiceFor({
      resumes: [base("a", "A"), base("b", "B"), base("c", "C")],
      scores: [],
      tailored: null,
    });
    expect(choice.kind === "ask" && choice.question.options).toEqual([
      { value: "a", label: "A" },
      { value: "b", label: "B" },
      { value: "c", label: "C" },
    ]);
  });

  it("f895ad5: recommends nothing when every option is unscored, tailored included, across three base resumes", () => {
    const choice = resumeChoiceFor({
      resumes: [base("a", "A"), base("b", "B"), base("c", "C")],
      scores: [],
      tailored: { id: "t1", resumeId: "b", ...TAILORED_FILE, offeredEditsCeilingScore: null },
    });
    expect(choice.kind === "ask" && choice.question.options).toEqual([
      {
        value: "tailored:t1",
        label: 'Tailored for this job, from "B" (projected match not recorded)',
      },
      { value: "a", label: "A" },
      { value: "b", label: "B" },
      { value: "c", label: "C" },
    ]);
  });

  it("f895ad5: an explicit null matchScore is treated exactly like an absent one -- no coercion to 0 or Infinity, no candidate either way", () => {
    const choice = resumeChoiceFor({
      resumes: [base("a", "A"), base("b", "B")],
      scores: [
        { resumeId: "a", matchScore: null },
        { resumeId: "b", matchScore: null },
      ],
      tailored: null,
    });
    expect(choice.kind === "ask" && choice.question.options).toEqual([
      { value: "a", label: "A" },
      { value: "b", label: "B" },
    ]);
  });

  it("f895ad5: a null-scored option FIRST in ranking order does not suppress a later, real score -- the loop must skip it, not stop at it", () => {
    // This is the mutant the thinness note above is really about, made
    // concrete and independent of any other test: `recommendedOptionValue`
    // must SKIP a null and keep scanning, not stop scanning the moment it
    // meets one. Every other no-score fixture in this file puts its null(s)
    // last or leaves every option null, so a loop that stops at the first
    // null (break) rather than skipping it (continue) would still produce
    // the right answer there by accident. Here the null comes first and a
    // real score follows, so stopping early would wrongly recommend
    // nothing instead of "B".
    const choice = resumeChoiceFor({
      resumes: [base("a", "A"), base("b", "B")],
      scores: [{ resumeId: "b", matchScore: 50 }],
      tailored: null,
    });
    expect(choice.kind === "ask" && choice.question.options).toEqual([
      { value: "a", label: "A" },
      { value: "b", label: "B (match 50) -- highest score, recommended" },
    ]);
  });
});

// ==========================================================================
// TICKET 988c9c9: THE ANSWER PATH.
//
// Everything above this line is about how the question is ASKED. Everything
// below is about reading the reply -- which, until this ticket, nothing
// anywhere did: `chooseResume` took `(userId, applicationId)` and so could
// not see the job the answer was stored against, which is why a resumed job
// re-asked the identical question forever.
//
// The end-to-end proof (a real worker, a real browser, a real paused row,
// answered and resumed) is test/applybot-answered-resume.test.ts. This half
// is the fast, fine-grained half: every branch of the resolution rule, so a
// mutation of any one of them has something to fail.
//
// PRIVACY, same as the rest of this file: every answer below is an id this
// test generated or a value this test invented. None came from a real form.
// ==========================================================================

/**
 * A real paused job for this application, carrying one question with the
 * given text, optionally answered. Built through the production functions --
 * enqueue, claim, pause, answer -- rather than raw SQL, so the row shapes are
 * the ones ApplyBot actually writes.
 */
async function pausedJob(options: {
  userId: string;
  applicationId: string;
  questions: readonly { text: string; answer?: unknown; options?: readonly string[] }[];
}): Promise<{ id: string; userId: string; applicationId: string }> {
  const enqueued = await enqueueApplyJob(options.userId, options.applicationId, "user");
  if (enqueued.kind !== "enqueued") throw new Error(`fixture: got ${enqueued.kind}`);
  const claimed = await claimNextApplyJob();
  if (claimed === null) throw new Error("fixture: claimNextApplyJob found nothing");
  if (claimed.id !== enqueued.job.id) throw new Error("fixture: claimed a different job");
  const paused = await pauseApplyJobForQuestions(
    claimed.id,
    claimed.leaseId,
    "fixture pause",
    options.questions.map((question) => ({
      questionText: question.text,
      controlKind: "choice" as const,
      kind: "field" as const,
      // REAL OPTIONS, since the `fable` review (988c9c9): this fixture wrote
      // `options: []`, which made every test built on it blind to the
      // difference between reading `question.answer` and reading
      // `question.options[0].value` -- with an empty list the latter is
      // `undefined` and any implementation falls back to the answer. A
      // mutant that read the first option survived the whole suite because
      // of it. The callers below now hand real option values AND answer one
      // that is not the first.
      options: (question.options ?? []).map((value) => ({ value, label: value })),
    })),
  );
  if (paused !== "paused") throw new Error(`fixture: pause returned ${paused}`);
  const rows = await listApplyJobQuestions(options.userId, claimed.id);
  const answers = rows
    .map((row, index) => ({ questionId: row.id, answer: options.questions[index].answer }))
    .filter((entry) => entry.answer !== undefined);
  if (answers.length > 0) {
    const written = await answerApplyJobQuestions(options.userId, claimed.id, answers);
    if (written !== answers.length) throw new Error(`fixture: wrote ${written} answers`);
  }
  return { id: claimed.id, userId: options.userId, applicationId: options.applicationId };
}

describe("chooseResume reads this job's stored answer back (ticket 988c9c9)", () => {
  async function twoResumes(email: string) {
    const user = await createUser(email);
    const alpha = await linkedResume(user.id, "Invented Alpha");
    const beta = await linkedResume(user.id, "Invented Beta");
    const application = await createApplication({
      userId: user.id,
      company: "Answer Co",
      role: "Engineer",
      jobUrl: "https://example.invalid/posting",
    });
    return { user, alpha, beta, application };
  }

  it("returns the answered resume instead of asking again -- and it is NOT the first option offered", async () => {
    const { user, alpha, beta, application } = await twoResumes("answered-base@example.com");
    // THE DISCRIMINATOR, corrected by the `fable` review. The row carries
    // production's own option order -- `listResumesForUser` is
    // `created_at DESC`, so beta (uploaded second) is offered FIRST -- and
    // the answer names alpha, the one at index 1. That is what separates
    // "consumed the answer" from "took the first option" or "took the
    // recommendation"; the earlier version of this test answered beta, which
    // both a correct implementation and a first-option bug produce.
    const offered = [beta.id, alpha.id];
    expect(offered[0]).not.toBe(alpha.id);
    const job = await pausedJob({
      userId: user.id,
      applicationId: application.id,
      questions: [{ text: RESUME_CHOICE_QUESTION_TEXT, answer: alpha.id, options: offered }],
    });
    expect(await chooseResume(job)).toEqual({
      kind: "chosen",
      resume: { resumeId: alpha.id, fileName: alpha.fileName, contentType: alpha.contentType },
    });
    expect(alpha.id).not.toBe(beta.id);
  });

  it("still asks when the question is there but UNANSWERED", async () => {
    const { user, application } = await twoResumes("unanswered@example.com");
    const job = await pausedJob({
      userId: user.id,
      applicationId: application.id,
      questions: [{ text: RESUME_CHOICE_QUESTION_TEXT }],
    });
    expect((await chooseResume(job)).kind).toBe("ask");
  });

  it("ignores an answer stored on a DIFFERENT question, even when its value names a resume", async () => {
    // The row is found by its question text, so an answer to some other
    // question -- a free-text box the user happened to paste an id into --
    // is not a resume choice.
    const { user, beta, application } = await twoResumes("other-question@example.com");
    const job = await pausedJob({
      userId: user.id,
      applicationId: application.id,
      questions: [{ text: "How did you hear about this role?", answer: beta.id }],
    });
    expect((await chooseResume(job)).kind).toBe("ask");
  });

  it("takes the LAST answered resume question when the job has asked twice", async () => {
    // A job can pause, be answered, run on and pause again; ordinals
    // continue across pauses, so the later answer is the user's more recent
    // word on it.
    const { user, alpha, beta, application } = await twoResumes("twice-asked@example.com");
    // Both rows carry the same production option order (beta first), and the
    // LAST answer names alpha -- so this discriminates the same way the test
    // above does, and additionally fails if the FIRST row's answer wins.
    const offered = [beta.id, alpha.id];
    const job = await pausedJob({
      userId: user.id,
      applicationId: application.id,
      questions: [
        { text: RESUME_CHOICE_QUESTION_TEXT, answer: beta.id, options: offered },
        { text: RESUME_CHOICE_QUESTION_TEXT, answer: alpha.id, options: offered },
      ],
    });
    const choice = await chooseResume(job);
    expect(choice.kind === "chosen" && choice.resume.resumeId).toBe(alpha.id);
    expect(choice.kind === "chosen" && choice.resume.resumeId).not.toBe(offered[0]);
  });

  it("does not read another job's answer", async () => {
    const { user, beta, application } = await twoResumes("other-job@example.com");
    const answered = await pausedJob({
      userId: user.id,
      applicationId: application.id,
      questions: [{ text: RESUME_CHOICE_QUESTION_TEXT, answer: beta.id, options: [beta.id] }],
    });
    // A second application, its own job, nothing answered on it.
    const other = await createApplication({
      userId: user.id,
      company: "Other Co",
      role: "Engineer",
      jobUrl: "https://example.invalid/other",
    });
    const unanswered = await pausedJob({
      userId: user.id,
      applicationId: other.id,
      questions: [{ text: RESUME_CHOICE_QUESTION_TEXT }],
    });
    expect(answered.id).not.toBe(unanswered.id);
    expect((await chooseResume(unanswered)).kind).toBe("ask");
  });

  it("does not read the answer as another USER (the question query is scoped by both)", async () => {
    const { user, beta, application } = await twoResumes("owner@example.com");
    const job = await pausedJob({
      userId: user.id,
      applicationId: application.id,
      questions: [{ text: RESUME_CHOICE_QUESTION_TEXT, answer: beta.id }],
    });
    const intruder = await createUser("intruder@example.com");
    await linkedResume(intruder.id, "Invented Intruder One");
    await linkedResume(intruder.id, "Invented Intruder Two");
    const intruderApplication = await createApplication({
      userId: intruder.id,
      company: "Intruder Co",
      role: "Engineer",
      jobUrl: "https://example.invalid/intruder",
    });
    // Same job id, the other user's identity: nothing resolves.
    const choice = await chooseResume({
      id: job.id,
      userId: intruder.id,
      applicationId: intruderApplication.id,
    });
    expect(choice.kind).toBe("ask");
  });

  it("asks again when the answered resume is no longer one of the options", async () => {
    // Reached here by answering with an id that is not in this user's list at
    // all -- the same state a deleted or re-owned resume would leave behind.
    // The answer names no file, so there is nothing to send and nothing is
    // substituted for it.
    const { user, application } = await twoResumes("stale-base@example.com");
    const job = await pausedJob({
      userId: user.id,
      applicationId: application.id,
      questions: [{ text: RESUME_CHOICE_QUESTION_TEXT, answer: randomUUID() }],
    });
    expect((await chooseResume(job)).kind).toBe("ask");
  });
});

describe("resumeChoiceFor's answer resolution -- every branch, without a database", () => {
  const base = (id: string, name: string) => ({
    id,
    name,
    fileName: `${name}.pdf`,
    contentType: "application/pdf",
  });
  const tailored = (id: string, resumeId: string) => ({
    id,
    resumeId,
    ...TAILORED_FILE,
    offeredEditsCeilingScore: null,
  });
  const twoResumes = [base("alpha", "Alpha"), base("beta", "Beta")];

  it("an answered base id wins over the recommendation, which is the whole point of asking", () => {
    // Alpha scores higher and would be marked "recommended"; she picked Beta.
    const choice = resumeChoiceFor({
      resumes: twoResumes,
      scores: [
        { resumeId: "alpha", matchScore: 99 },
        { resumeId: "beta", matchScore: 1 },
      ],
      tailored: null,
      priorAnswer: "beta",
    });
    expect(choice).toEqual({
      kind: "chosen",
      resume: { resumeId: "beta", fileName: "Beta.pdf", contentType: "application/pdf" },
    });
  });

  it("an answered TAILORED value keeps its prefix and carries the tailored file's own name and type", () => {
    const choice = resumeChoiceFor({
      resumes: twoResumes,
      scores: undefined,
      tailored: tailored("t1", "alpha"),
      priorAnswer: `${TAILORED_RESUME_OPTION_VALUE_PREFIX}t1`,
    });
    expect(choice).toEqual({
      kind: "chosen",
      resume: {
        resumeId: "tailored:t1",
        fileName: TAILORED_FILE.fileName,
        contentType: TAILORED_FILE.contentType,
      },
    });
  });

  it("a tailored value naming a SUPERSEDED attempt asks again", () => {
    const choice = resumeChoiceFor({
      resumes: twoResumes,
      scores: undefined,
      tailored: tailored("t2", "alpha"),
      priorAnswer: `${TAILORED_RESUME_OPTION_VALUE_PREFIX}t1`,
    });
    expect(choice.kind).toBe("ask");
  });

  it("a tailored value with no tailored attempt at all asks again", () => {
    const choice = resumeChoiceFor({
      resumes: twoResumes,
      scores: undefined,
      tailored: null,
      priorAnswer: `${TAILORED_RESUME_OPTION_VALUE_PREFIX}t1`,
    });
    expect(choice.kind).toBe("ask");
  });

  it("does not resolve a bare tailored uuid without the prefix -- the two id spaces stay separate", () => {
    // `t1` is a tailored_resumes id. Unprefixed it must match nothing: the
    // prefix is what tells a reader which table to look in, and accepting the
    // bare id would be the silent cross-table match it exists to prevent.
    const choice = resumeChoiceFor({
      resumes: twoResumes,
      scores: undefined,
      tailored: tailored("t1", "alpha"),
      priorAnswer: "t1",
    });
    expect(choice.kind).toBe("ask");
  });

  it("an unknown id asks again rather than substituting anything", () => {
    const choice = resumeChoiceFor({
      resumes: twoResumes,
      scores: [{ resumeId: "alpha", matchScore: 99 }],
      tailored: null,
      priorAnswer: "gamma",
    });
    expect(choice.kind).toBe("ask");
  });

  it.each([
    ["an empty string", ""],
    ["a number", 7],
    ["a boolean", true],
    ["an object", { resumeId: "beta" }],
    ["an array", ["beta"]],
    ["an explicit null", null],
  ])("ignores %s as an answer to this question", (_label, priorAnswer) => {
    // `answer` is jsonb and design §4.3 stores it unnormalised, so all of
    // these can physically land in the column. None identifies a resume, and
    // none is coerced into one -- `String(["beta"])` is `"beta"`, which is
    // exactly the coercion this must not do.
    const choice = resumeChoiceFor({
      resumes: twoResumes,
      scores: undefined,
      tailored: null,
      priorAnswer,
    });
    expect(choice.kind).toBe("ask");
  });

  it("behaves exactly as before when priorAnswer is omitted entirely", () => {
    const withOmitted = resumeChoiceFor({
      resumes: twoResumes,
      scores: [{ resumeId: "beta", matchScore: 50 }],
      tailored: null,
    });
    const withNull = resumeChoiceFor({
      resumes: twoResumes,
      scores: [{ resumeId: "beta", matchScore: 50 }],
      tailored: null,
      priorAnswer: null,
    });
    expect(withOmitted).toEqual(withNull);
    expect(withOmitted.kind).toBe("ask");
  });
});
