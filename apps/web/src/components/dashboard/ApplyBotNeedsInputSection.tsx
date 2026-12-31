import type {
  ApplicationResponse,
  ApplyBotAnswerInput,
  ApplyBotFillValue,
  ApplyBotPausedJobResponse,
  ApplyBotPausedQuestionResponse,
  ApplyBotPlanEntry,
  ApplyBotPlanRecord,
} from "@friendly-job-finder/shared";
import { useEffect, useRef, useState } from "react";

import { ApplyBotPresenceControl } from "@/components/dashboard/ApplyBotPresenceControl";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import {
  abandonApplyBotJob,
  answerApplyBotJobQuestions,
  listApplyBotJobsNeedingInput,
  resumeApplyBotJob,
} from "@/lib/api";
import { roleLabel } from "@/lib/unknownRole";

/**
 * "Needs your input" (ticket b1f1a40, ApplyBot epic 7dfa30b, child #6).
 *
 * The half of ApplyBot the user actually sees: children #1-#5 can read a
 * form, decide what it can answer, fill it, and pause when it cannot --
 * but nothing surfaced that pause until this ticket. This section is that
 * surface: every job of the signed-in user currently waiting on them, the
 * plan ApplyBot built before it got stuck, a way to answer, and a way to
 * resume.
 *
 * SELF-CONTAINED, like EmailToolsSection -- fetches its own data rather
 * than taking the paused jobs as a prop. `refreshToken` (ticket c348eaa)
 * does not change that: the dashboard tells this section WHEN something
 * may have changed, not WHAT changed, so this section still owns the
 * fetch, the decode and the failure posture. See that prop's own comment
 * for why the dashboard is the thing that knows "when".
 *
 * `applications` IS a prop, though: the API
 * deliberately returns only `applicationId` (see routes.ts's comment),
 * so this section looks up the company/role label from the SAME
 * applications list DashboardPage already has in state, rather than the
 * backend joining it a second way.
 *
 * NOT AN ANNOUNCEMENT (ticket 633c31a, Nicole's "pretty unsettling"
 * verdict on a prototype banner). This renders as a calm, collapsed-by-
 * default list the user can act on whenever they want -- nothing pops up,
 * nothing auto-expands, and a job that is still paused tomorrow looks
 * exactly the same as it does today. Gated behind APPLYBOT_UI_ENABLED by
 * its caller, same as every other ApplyBot surface.
 */

/**
 * Renders nothing while this hasn't resolved yet, same posture as the
 * application-preferences nudge's tri-state flags: a fetch that is merely
 * slow must not flash an empty section into existence and then fill it.
 *
 * NO SEPARATE "error" PHASE, deliberately. A failed fetch (network error,
 * non-2xx, or a 200 whose body isn't the shape listApplyBotJobsNeedingInput
 * expects) is folded into `jobs: []` -- the same render as "nothing
 * paused" -- rather than a visible error card. This is a supplementary
 * dashboard surface, not a critical path: failing silently costs the user
 * one dashboard load where a real pause doesn't show up yet (it is still
 * there next load), while an error card would be the exact "unsettling"
 * announcement ticket 633c31a warns against, on every page view where the
 * backend merely hiccups.
 */
type LoadState = { phase: "loading" } | { phase: "loaded"; jobs: ApplyBotPausedJobResponse[] };

const INPUT_CLASS =
  "w-full rounded-md border border-border bg-background px-3 py-2 text-sm focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring";

/** What this job's company/role label should read, falling back honestly when the application isn't in the list this render has. */
function applicationLabel(
  applicationId: string,
  applications: readonly Pick<ApplicationResponse, "id" | "company" | "role">[],
): string {
  const application = applications.find((app) => app.id === applicationId);
  if (application === undefined) return "an application";
  return `${application.company} — ${roleLabel(application.role)}`;
}

/**
 * Review fix (b1f1a40, second pass): true unless `destination.reason` is
 * the exact same sentence as `fillPermission.reason` -- see the call
 * site's comment for why that collision happens (plan.ts's `permissionFor`
 * copies `destination.reason` verbatim into the `destination_policy`
 * branch). When `fillPermission` is permitted there is no
 * `fillPermission.reason` to collide with, so `destination.reason` always
 * shows.
 */
function shouldShowDestinationReason(plan: ApplyBotPlanRecord): boolean {
  if (plan.fillPermission.permitted) return true;
  return plan.destination.reason !== plan.fillPermission.reason;
}

/**
 * A fill value in plain English -- review fix (b1f1a40): the plan's
 * entries were recorded by the backend from day one but the dashboard
 * only ever read `applyFormUrl` off it, which meant §7.2's "every answer
 * it would have given" never actually reached the user. `file` always
 * means the chosen resume (ApplyBotFillValue has no other `source`), so
 * it names that rather than repeating "attached" with nothing to attach.
 */
function renderFillValue(value: ApplyBotFillValue): string {
  switch (value.kind) {
    case "text":
      return value.text;
    case "number":
      return String(value.number);
    case "boolean":
      return value.checked ? "Yes" : "No";
    case "option":
      // `optionLabel` is what the human reads for this choice; `option`
      // is only what the DOM requires (ticket 0c6494c -- a vendor that
      // ships no `value=` attribute, measured on Ashby, otherwise shows
      // HTML's own "on" fallback here instead of the answer, "Yes").
      //
      // FALLS BACK TO `option` WHEN THE LABEL IS MISSING OR EMPTY --
      // review finding (0c6494c): `applybot_job_plans.plan` is persisted
      // jsonb that `findApplyJobPlan` casts with no validation, so a row
      // written before this ticket has neither new field at all, and an
      // `aria-label`-only control can legitimately produce an empty
      // label today (`classifyYesNoOption` accepts label OR value, so a
      // control with no visible label text still classifies). Either
      // way this must render SOMETHING rather than an empty string or a
      // crash on `.join` of `undefined`.
      return value.optionLabel || value.option;
    case "options":
      return (value.optionLabels ?? value.options).join(", ");
    case "file":
      return "the resume ApplyBot chose";
  }
}

/**
 * What ApplyBot decided for every control that was NOT a pause question
 * (design §6.8's last bullet: "the user sees what ApplyBot did decide,
 * not only what it got stuck on").
 *
 * REVIEW FIX (b1f1a40, second pass): an `ask` entry is skipped here ONLY
 * when its question text is already in `questionTexts` -- i.e. it is
 * ALSO one of `job.questions`, rendered by `QuestionField` below. That
 * 1:1 correspondence holds for the fill.ts producer
 * (`questions: prepared.plan.questions.map(questionDraftFor)`), but NOT
 * for the other two pause producers: a submit refusal's `questions` is a
 * literal one-element array (`[submitRefusalQuestion(...)]`) and a
 * resume-choice ambiguity's is `[resumeChoice.question]` -- both can
 * coexist with a `fillPlan` that has its OWN real `ask` entries from
 * fields the form asked about, and those never reached
 * `applybot_job_questions` at all. An unmatched `ask` is rendered
 * read-only ("left for you to answer") rather than silently dropped --
 * the earlier version of this comment claimed the two lists were always
 * the same list, which was false on exactly the two pause kinds this
 * ticket was told to make render sensibly.
 */
function PlanSummary({
  jobId,
  entries,
  questionTexts,
}: {
  jobId: string;
  entries: ApplyBotPlanEntry[];
  questionTexts: ReadonlySet<string>;
}) {
  const rows = entries.filter(
    (entry) => entry.action !== "ask" || !questionTexts.has(entry.question.text),
  );
  if (rows.length === 0) return null;
  return (
    <ul data-testid={`applybot-plan-entries-${jobId}`} className="flex flex-col gap-1 text-sm">
      {rows.map((entry) => (
        <li key={entry.controlId} className="text-foreground">
          <span className="font-medium">{entry.label}:</span>{" "}
          {entry.action === "fill" ? (
            <span data-testid={`applybot-plan-entry-fill-${jobId}-${entry.controlId}`}>
              {renderFillValue(entry.value)}
            </span>
          ) : entry.action === "skip" ? (
            <span
              data-testid={`applybot-plan-entry-skip-${jobId}-${entry.controlId}`}
              className="text-muted-foreground"
            >
              left blank
            </span>
          ) : (
            <span
              data-testid={`applybot-plan-entry-ask-${jobId}-${entry.controlId}`}
              className="text-muted-foreground"
            >
              left for you to answer
            </span>
          )}
        </li>
      ))}
    </ul>
  );
}

/**
 * A job's questions with REPEATED ASKS COLLAPSED (ticket 6dbe783): two rows
 * whose `questionText` is byte-identical are the same question asked twice,
 * and the card rendered both.
 *
 * WHY THE DISPLAY FIX AND NOT "STOP CREATING THE SECOND ROW", which was the
 * other option this ticket was given. Three reasons, in order of weight:
 *
 *  1. Not creating it means the worker knowing, on a re-plan, that it has
 *     already asked this -- i.e. reading the question/answer rows back,
 *     which is exactly `988c9c9`'s scope ("a resumed job must not re-ask a
 *     question it already has an answer for") and is in flight right now.
 *     Doing it here would be two agents writing the same fix.
 *  2. It cannot fix the rows that ALREADY EXIST. There are duplicate rows
 *     on live paused jobs today; only a display fix clears them off the
 *     card, and this ticket is explicitly forbidden from touching those
 *     rows.
 *  3. It is the half that can ship alone. The ordering constraint on this
 *     chain is that `17f7bf2` and `988c9c9` must not land before each
 *     other; a render-time collapse is coupled to neither.
 *
 * KEEPS THE EARLIEST OCCURRENCE, which is a deliberate choice and not an
 * accident of iteration order: `listApplyJobQuestions` orders by `ordinal`
 * and `pauseApplyJobForQuestions` CONTINUES the numbering on each new pause,
 * so the earliest row is the oldest ask. Keeping it means the question's
 * `id` -- which is what `drafts` is keyed by and what "Save answers" writes
 * to -- does not change when a later pause appends another duplicate, so a
 * refetch cannot silently move the user's typing onto a different row.
 *
 * MATCHES ON `questionText` ALONE. Within one job that is the question's
 * identity: the same employer control asked twice produces the same
 * sentence, and two genuinely different controls do not share one. It
 * deliberately does not compare `options` as well -- a re-ask whose option
 * list has legitimately changed (a resume uploaded since the first ask) is
 * still the same question, and showing it twice because the lists differ
 * would be the defect this exists to remove.
 */
function collapseRepeatedQuestions(
  questions: readonly ApplyBotPausedQuestionResponse[],
): ApplyBotPausedQuestionResponse[] {
  const seen = new Set<string>();
  const kept: ApplyBotPausedQuestionResponse[] = [];
  for (const question of questions) {
    if (seen.has(question.questionText)) continue;
    seen.add(question.questionText);
    kept.push(question);
  }
  return kept;
}

/**
 * True when pressing Resume on this pause CANNOT resolve it -- the third
 * pause category, *answerable but not yet actionable* (ticket 6dbe783; see
 * `notYetActionable`'s comment in shared for what the server means by it
 * and `isNotYetActionableQuestion` in apps/api for where the rule lives).
 *
 * WHAT A PRESS COSTS WHEN THIS IS TRUE, which is why the button is withheld
 * rather than merely re-styled: the worker re-navigates and re-plans, which
 * is one `applybot_field_mapping` call -- 107,100 input tokens, measured at
 * $0.22-$0.24 -- and then stops at the identical question, verified
 * byte-identical by hash on two live rows. Two presses were roughly half of
 * ApplyBot's lifetime spend. The attempt cap does not save the user either:
 * `resumeApplyJob` decrements `attempts` while the claim re-increments it,
 * on purpose, so `MAX_APPLY_JOB_ATTEMPTS` never bites on a resume loop.
 *
 * `some`, NOT `every` -- the money argument decides this. The next run
 * stops at the FIRST question it cannot get past, so one not-yet-actionable
 * question among several makes the whole press futile, not a fraction of
 * it. No pause mixes the two kinds today (apps/api's submission/plan.ts
 * returns the resume choice as its pause's only question), so this cannot
 * currently withhold Resume from a pause that has something resolvable in
 * it; if one ever does, withholding is still the honest answer, because the
 * press would still be paid for and still end up back here.
 */
function resumeCannotResolve(questions: readonly ApplyBotPausedQuestionResponse[]): boolean {
  return questions.some((question) => question.notYetActionable);
}

/** A draft answer per question, keyed by questionId, scoped to one job. */
type AnswerDrafts = Record<string, string | string[]>;

function isBlankDraft(value: string | string[] | undefined): boolean {
  if (value === undefined) return true;
  return Array.isArray(value) ? value.length === 0 : value.trim().length === 0;
}

/** Seeds a job's drafts from whatever it has already answered, so a reopened section shows the user's own prior answer rather than a blank box. */
function seedDrafts(job: ApplyBotPausedJobResponse): AnswerDrafts {
  const drafts: AnswerDrafts = {};
  for (const question of job.questions) {
    if (question.answer !== null) drafts[question.id] = question.answer;
  }
  return drafts;
}

/**
 * Drops `jobId`'s entry from a per-job map, if present -- the shared piece
 * of `removeJob` below's six clears (ticket 0513370). Returns the same
 * reference when there's nothing to drop, so a setState updater that calls
 * this is a no-op (no extra render) for every map the removed job never
 * touched.
 */
function withoutJobId<T>(map: Record<string, T>, jobId: string): Record<string, T> {
  if (!(jobId in map)) return map;
  const { [jobId]: _removed, ...rest } = map;
  return rest;
}

/**
 * `withoutJobId` for several ids at once -- what a refetch uses to hand an
 * ARRIVING job clean per-job state (ticket c348eaa; see the fetch effect's
 * own comment for why arrival is the moment that matters). Inherits the
 * same-reference bail-out, so a set whose ids are all absent is a no-op.
 */
function withoutJobIds<T>(map: Record<string, T>, jobIds: ReadonlySet<string>): Record<string, T> {
  let next = map;
  for (const jobId of jobIds) next = withoutJobId(next, jobId);
  return next;
}

export function ApplyBotNeedsInputSection({
  applications,
  refreshToken = 0,
  onPausedCountChange,
}: {
  applications: readonly Pick<ApplicationResponse, "id" | "company" | "role">[];
  /**
   * Bumped by DashboardPage every time its ApplyBot queue poll reads the
   * queue again, which is what makes a pause reach an ALREADY-OPEN
   * dashboard (ticket c348eaa). Before this, the fetch below ran once per
   * mount and nothing ever re-ran it, so a job that paused while the page
   * was open was invisible until a reload -- measured, not inferred: with
   * the queue reporting `1 running` and then `0 running / 0 queued`, this
   * endpoint was called exactly ONCE and no card ever appeared.
   *
   * WHY THE DASHBOARD DRIVES THIS RATHER THAN A POLL OF OUR OWN. The
   * queue poll already runs exactly while the bot can still produce a
   * pause, and -- this is the part that makes the coupling pay -- its
   * LAST tick is the one that observes the pause, because a `needs_human`
   * job is counted as neither queued nor running and so is precisely what
   * drains the queue to zero. So the signal this section needs is already
   * being generated, on a loop that already has a correct stop condition.
   * A second poll in here would have to invent its own, and an unbounded
   * poll is a different defect, not a fix.
   *
   * OPTIONAL, defaulting to 0, so this section still works rendered on its
   * own -- it then behaves exactly as it did before this ticket (one fetch
   * per mount). The real wiring is pinned by DashboardPage's own tests,
   * not by this default.
   */
  refreshToken?: number;
  /**
   * How many jobs are waiting on the user right now -- reported UPWARD to
   * DashboardPage so its queue display can include them (ticket 78a59aa),
   * and `null` while this section has not resolved its first fetch.
   *
   * THE RETURN PATH ON c348eaa's OWN WIRE. That ticket gave the dashboard
   * a way to tell this section when to look; this is the answer coming
   * back. The division of labour is unchanged and deliberate -- the
   * dashboard says WHEN, this section still owns the fetch, the decode and
   * the failure posture, and hands back only a count derived from what it
   * actually decided to render.
   *
   * WHY THE COUNT COMES FROM HERE AND NOT FROM THE QUEUE ENDPOINT. The
   * defect this fixes is that the queue line and the cards below it
   * CONTRADICTED each other: the line said "empty" while a card sat right
   * next to it. Adding a `needs_human` count to GET /applybot/jobs/queue
   * would have fixed the number and left the contradiction reachable in
   * the other direction, because the two predicates are not the same one.
   * This section's list is `status = 'needs_human' AND phase =
   * ANY(PRE_SUBMIT_PHASES)`; a bare `status = 'needs_human'` count also
   * counts a job at or past the submit boundary, which
   * listApplyJobsNeedingInputForUser deliberately excludes because there
   * is nothing to answer and no resolution path for it at all (see
   * EnqueueOutcome's `needs-human` comment in apps/api's jobs.ts, and
   * abandonApplyJob's predicate, which refuses that case on purpose).
   * That would report "1 waiting on you" with no card anywhere and nothing
   * the user could do about it -- a new silence of exactly the shape this
   * ticket exists to remove. Derived from the rendered list instead, the
   * line and the cards cannot disagree, because there is only one answer.
   *
   * A FAILED FETCH REPORTS 0, NOT null. That is this section's documented
   * posture folded through unchanged (see LoadState): a failure renders
   * exactly like "nothing paused", so it must also COUNT as nothing
   * paused. Anything else would put the line and the cards back into
   * disagreement on the one path where comparing them is hardest.
   *
   * OPTIONAL, like `refreshToken`: this section still works rendered on
   * its own, and the real wiring is pinned by DashboardPage's own tests.
   */
  onPausedCountChange?: (pausedCount: number | null) => void;
}) {
  const [state, setState] = useState<LoadState>({ phase: "loading" });
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [drafts, setDrafts] = useState<Record<string, AnswerDrafts>>({});
  const [saving, setSaving] = useState<Record<string, boolean>>({});
  const [resuming, setResuming] = useState<Record<string, boolean>>({});
  const [abandoning, setAbandoning] = useState<Record<string, boolean>>({});
  const [actionError, setActionError] = useState<Record<string, string | null>>({});

  /**
   * Drops `jobId` from `jobs` AND every per-job map keyed by it (ticket
   * 0513370). Before this, each of the five removal paths below was a
   * byte-identical copy of just the `jobs` filter, leaving `drafts`,
   * `expanded`, `saving`, `resuming`, `abandoning` and `actionError` entries
   * behind for the life of this mount.
   *
   * That leak was unreachable when `0513370` landed, because a removed
   * jobId could never return to the list -- one fetch per mount, no
   * polling, nothing that re-added a job. TICKET c348eaa CHANGED THAT: the
   * fetch effect below now re-runs on `refreshToken`, so a removed jobId
   * CAN come back. This clear is therefore load-bearing now rather than
   * merely tidy -- and it is still not sufficient on its own, because it
   * runs at the instant it is called and an in-flight handler writes back
   * after it. The fetch effect's arrival clearing is the half that covers
   * that; see its comment.
   */
  function removeJob(jobId: string) {
    setState((prev) =>
      prev.phase === "loaded"
        ? { phase: "loaded", jobs: prev.jobs.filter((job) => job.jobId !== jobId) }
        : prev,
    );
    setDrafts((prev) => withoutJobId(prev, jobId));
    setExpanded((prev) => withoutJobId(prev, jobId));
    setSaving((prev) => withoutJobId(prev, jobId));
    setResuming((prev) => withoutJobId(prev, jobId));
    setAbandoning((prev) => withoutJobId(prev, jobId));
    setActionError((prev) => withoutJobId(prev, jobId));
  }

  /**
   * The jobIds in `jobs` as of the last commit, mirrored into a ref
   * (ticket c348eaa). The fetch effect below needs to tell an ARRIVING
   * job from one that was already on screen, and it cannot take `state`
   * as a dependency to find out -- that would re-fetch on every list
   * change, including the ones the fetch itself causes.
   */
  const knownJobIdsRef = useRef<ReadonlySet<string>>(new Set());
  useEffect(() => {
    knownJobIdsRef.current = new Set(
      state.phase === "loaded" ? state.jobs.map((job) => job.jobId) : [],
    );
  }, [state]);

  /**
   * Re-runs whenever `refreshToken` changes -- see that prop's comment for
   * who bumps it and why that is the right clock.
   *
   * A JOB THAT ARRIVES IN THE LIST ARRIVES CLEAN. This is the hazard
   * recorded on this ticket by `0513370`'s reviewer, and a refetch is
   * exactly what makes it reachable: `removeJob` clears a job's per-job
   * state at the instant it is called, but a concurrently in-flight
   * handler writes back AFTERWARDS. Save, resume and abandon are each
   * disabled only by their own flag, so a user can start a save and then a
   * resume on the same job; if the resume resolves first and removes the
   * card, the save's later `setSaving(..., false)` and its error write
   * re-add entries for a jobId no longer in `jobs`. Benign while a removed
   * jobId could never come back -- and from here it can. So every per-job
   * entry of an arriving jobId is dropped, and its drafts are reseeded
   * from what the SERVER says it has answered. The user cannot see a
   * "Couldn't save your answers just now." belonging to an action they
   * already superseded, cannot inherit a stuck `saving` flag, and gets a
   * collapsed card rather than one mysteriously pre-expanded.
   *
   * Equally important, a job ALREADY on screen is left completely alone:
   * its draft is the thing the user may be typing into right now, and a
   * five-second refetch that reseeded it from the server would delete what
   * they were writing. That is why this diffs arrivals instead of
   * reseeding everything.
   *
   * Departures are deliberately NOT pruned here. A job dropping out of a
   * refetch leaves its per-job entries behind, exactly as `0513370`
   * describes -- but arrival clearing means nothing can ever read them
   * again, so pruning twice would buy nothing.
   */
  // biome-ignore lint/correctness/useExhaustiveDependencies: refreshToken is a deliberate re-run trigger, not a value this effect reads -- same pattern as DashboardPage's applicationsRetryToken.
  useEffect(() => {
    let cancelled = false;
    (async () => {
      const result = await listApplyBotJobsNeedingInput();
      if (cancelled) return;
      if (!result.ok) {
        // See LoadState's comment: a failed fetch renders exactly like
        // "nothing paused", not as a visible error.
        //
        // ONLY WHILE STILL LOADING, though (ticket c348eaa). At mount that
        // is unchanged behaviour -- there is nothing on screen to keep. On
        // a REFETCH there is, and blanking it would make every card on the
        // dashboard vanish and then silently reappear on one hiccup of a
        // poll that now runs every few seconds -- the "unsettling" the
        // whole section is built to avoid (633c31a). A failed refetch
        // simply tells us nothing, so it changes nothing.
        setState((prev) => (prev.phase === "loaded" ? prev : { phase: "loaded", jobs: [] }));
        return;
      }
      const jobs = result.data.jobs;
      const arrived = new Set(
        jobs.map((job) => job.jobId).filter((jobId) => !knownJobIdsRef.current.has(jobId)),
      );
      setState({ phase: "loaded", jobs });
      setDrafts((prev) => {
        const next = { ...prev };
        for (const job of jobs) {
          if (arrived.has(job.jobId) || next[job.jobId] === undefined) {
            next[job.jobId] = seedDrafts(job);
          }
        }
        return next;
      });
      if (arrived.size > 0) {
        setExpanded((prev) => withoutJobIds(prev, arrived));
        setSaving((prev) => withoutJobIds(prev, arrived));
        setResuming((prev) => withoutJobIds(prev, arrived));
        setAbandoning((prev) => withoutJobIds(prev, arrived));
        setActionError((prev) => withoutJobIds(prev, arrived));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [refreshToken]);

  function setDraft(jobId: string, questionId: string, value: string | string[]) {
    setDrafts((prev) => ({ ...prev, [jobId]: { ...(prev[jobId] ?? {}), [questionId]: value } }));
  }

  async function handleSaveAnswers(jobId: string) {
    const jobDrafts = drafts[jobId] ?? {};
    const answers: ApplyBotAnswerInput[] = Object.entries(jobDrafts)
      .filter(([, value]) => !isBlankDraft(value))
      .map(([questionId, answer]) => ({ questionId, answer }));
    if (answers.length === 0) return;

    setSaving((prev) => ({ ...prev, [jobId]: true }));
    setActionError((prev) => ({ ...prev, [jobId]: null }));
    const result = await answerApplyBotJobQuestions(jobId, answers);
    setSaving((prev) => ({ ...prev, [jobId]: false }));
    if (!result.ok) {
      // Ticket b26ada9: a 404 here means the job moved on -- resumed,
      // succeeded, failed, or abandoned -- while this form was still open
      // on screen (abandon's "End this application" sits on the same card,
      // so pressing it and then submitting a stale form is now ordinary,
      // not a corner case). Retrying would just 404 again: there is
      // nothing left to save answers ONTO. So this drops the card instead
      // of showing a "Try again" that can never succeed -- same posture as
      // a successful resume/abandon, which also just removes the card with
      // no further message, and the calm, no-announcement style this
      // section already commits to (see its own header comment).
      //
      // Any OTHER failure (network, 500, ...) keeps the existing calm error
      // line -- those really might succeed on retry.
      if (result.status === 404) {
        removeJob(jobId);
        return;
      }
      setActionError((prev) => ({
        ...prev,
        [jobId]: "Couldn't save your answers just now. Try again.",
      }));
      return;
    }
    setState((prev) =>
      prev.phase === "loaded"
        ? {
            phase: "loaded",
            jobs: prev.jobs.map((job) =>
              job.jobId === jobId ? { ...job, questions: result.data.questions } : job,
            ),
          }
        : prev,
    );
  }

  async function handleResume(jobId: string) {
    setResuming((prev) => ({ ...prev, [jobId]: true }));
    setActionError((prev) => ({ ...prev, [jobId]: null }));
    const result = await resumeApplyBotJob(jobId);
    setResuming((prev) => ({ ...prev, [jobId]: false }));
    if (!result.ok) {
      // Ticket 4bd36ed: a 404 here means the same thing it means on the
      // answers path (b26ada9) -- the job moved on in another tab or on
      // another device, there is nothing left to resume, and "Try again"
      // would just 404 again. Drop the card instead, same as a successful
      // resume. Any OTHER failure (network, 500, ...) keeps the existing
      // calm error line -- those really might succeed on retry.
      if (result.status === 404) {
        removeJob(jobId);
        return;
      }
      setActionError((prev) => ({
        ...prev,
        [jobId]: "Couldn't resume this application just now. Try again.",
      }));
      return;
    }
    removeJob(jobId);
  }

  /**
   * Ends a structural pause (ticket 5774682) -- the only way out of a pause
   * that Resume can never actually resolve, since re-planning a multi-page
   * form reaches the same pause every time. Same shape as handleResume:
   * no confirmation step (`633c31a` -- a modal or warning banner is
   * exactly what this dashboard has already rejected), and success removes
   * the job from this list the same way a resume does, because the job has
   * left `needs_human` either way.
   */
  async function handleAbandon(jobId: string) {
    setAbandoning((prev) => ({ ...prev, [jobId]: true }));
    setActionError((prev) => ({ ...prev, [jobId]: null }));
    const result = await abandonApplyBotJob(jobId);
    setAbandoning((prev) => ({ ...prev, [jobId]: false }));
    if (!result.ok) {
      // Ticket 4bd36ed: same reasoning as handleResume's 404 branch above
      // -- the job is already gone from needs_human, so there is nothing
      // left to abandon and "Try again" can never succeed. Any OTHER
      // failure keeps the existing calm error line.
      if (result.status === 404) {
        removeJob(jobId);
        return;
      }
      setActionError((prev) => ({
        ...prev,
        [jobId]: "Couldn't end this application just now. Try again.",
      }));
      return;
    }
    removeJob(jobId);
  }

  /**
   * Reports `pausedCount` upward whenever it changes (ticket 78a59aa) --
   * see the prop's own comment for why this section is the source of that
   * number rather than the queue endpoint.
   *
   * THE CALLBACK LIVES IN A REF ON PURPOSE. DashboardPage passes an inline
   * arrow, so a fresh function identity arrives on every one of its
   * renders; depending on it directly would fire this effect on renders
   * where the count had not moved at all. The COUNT is the honest
   * dependency -- this effect's whole job is "tell the parent when this
   * number changes" -- and the ref keeps the call current without making
   * identity a trigger. The ref-sync effect is declared FIRST so it has
   * already run by the time the reporting effect fires in the same commit.
   *
   * IT RUNS EVEN THOUGH BOTH RETURNS BELOW RENDER NOTHING, which is the
   * point: zero is the answer the queue display most needs ("nothing is
   * waiting on you" is what lets the line say "empty" truthfully), and
   * `null` ("not resolved yet") is what stops the line from saying
   * anything at all. Both have to reach the parent from a component that
   * is, visually, absent.
   */
  const onPausedCountChangeRef = useRef(onPausedCountChange);
  useEffect(() => {
    onPausedCountChangeRef.current = onPausedCountChange;
  });
  const pausedCount = state.phase === "loaded" ? state.jobs.length : null;
  useEffect(() => {
    onPausedCountChangeRef.current?.(pausedCount);
  }, [pausedCount]);

  if (state.phase === "loading") return null;

  if (state.jobs.length === 0) return null;

  return (
    <Card data-testid="applybot-needs-input" className="mb-4">
      <CardHeader className="pb-2">
        <CardTitle className="text-base font-medium">Needs your input</CardTitle>
      </CardHeader>
      <CardContent className="flex flex-col divide-y divide-border p-0">
        {state.jobs.map((job) => {
          const isOpen = expanded[job.jobId] === true;
          // Ticket 6dbe783: both of these are derived once per job and used
          // by everything below -- the collapsed list is what renders, so
          // the plan summary's "already shown as a question" set and the
          // futility check are computed from the same list the user sees.
          const questions = collapseRepeatedQuestions(job.questions);
          const cannotResume = resumeCannotResolve(questions);
          return (
            <div
              key={job.jobId}
              data-testid={`applybot-paused-job-${job.jobId}`}
              className="px-6 py-3"
            >
              <button
                type="button"
                data-testid={`applybot-paused-job-toggle-${job.jobId}`}
                onClick={() => setExpanded((prev) => ({ ...prev, [job.jobId]: !isOpen }))}
                className="flex w-full items-start justify-between gap-3 text-left"
              >
                <div>
                  <p className="text-sm font-medium text-foreground">
                    {applicationLabel(job.applicationId, applications)}
                  </p>
                  <p className="text-sm text-muted-foreground">{job.summary}</p>
                </div>
                <span className="shrink-0 text-xs text-muted-foreground">
                  {isOpen ? "Hide" : "Review"}
                </span>
              </button>

              {/*
                Ticket ab799e1 (child of 8452607, Nicole's decision):
                always visible, independent of `isOpen` -- she has three
                of these paused jobs and the point of this prototype is
                for her to feel "one press per job" by scanning this list,
                not by expanding each card's Q&A detail first. See
                ApplyBotPresenceControl's own doc comment for why this is
                safe to render unconditionally: it has no network import
                and nothing behind it to reach.
              */}
              <div className="mt-2">
                <ApplyBotPresenceControl jobId={job.jobId} />
              </div>

              {isOpen ? (
                <div className="mt-3 flex flex-col gap-3">
                  {job.plan?.applyFormUrl ? (
                    <a
                      href={job.plan.applyFormUrl}
                      target="_blank"
                      rel="noreferrer"
                      data-testid={`applybot-apply-link-${job.jobId}`}
                      className="text-sm font-medium underline-offset-4 hover:underline"
                    >
                      Open the application
                    </a>
                  ) : null}

                  {/*
                    Review fix (b1f1a40): `fillPermission.reason` and
                    `destination.reason` are both sentences the backend
                    already wrote for the dashboard to show verbatim
                    (ApplyBotFillPermission's own doc comment) -- neither
                    reached a render target before this fix.

                    REVIEW FIX, second pass: `destination.reason` is
                    skipped when it is the SAME STRING as
                    `fillPermission.reason` -- `permissionFor`'s
                    `destination_policy` branch sets
                    `{ source: "destination_policy", reason: policy.reason }`,
                    i.e. copies `destination.reason` verbatim, and showing
                    both unconditionally duplicated that one sentence on
                    screen. `destination.reason` carries no "safe to show
                    verbatim" guarantee of its own in shared (unlike
                    `fillPermission.reason`), so it is shown only when it
                    adds information the other line does not already give.
                  */}
                  {job.plan && !job.plan.fillPermission.permitted ? (
                    <p
                      data-testid={`applybot-fill-permission-reason-${job.jobId}`}
                      className="text-sm text-muted-foreground"
                    >
                      {job.plan.fillPermission.reason}
                    </p>
                  ) : null}
                  {job.plan && shouldShowDestinationReason(job.plan) ? (
                    <p
                      data-testid={`applybot-destination-reason-${job.jobId}`}
                      className="text-sm text-muted-foreground"
                    >
                      {job.plan.destination.reason}
                    </p>
                  ) : null}

                  {/*
                    Review fix (b1f1a40): §7.2's "every answer it would
                    have given" -- the plan's fill/skip entries, which the
                    backend has recorded since the first version of this
                    component but which nothing ever rendered.
                  */}
                  {job.plan ? (
                    <PlanSummary
                      jobId={job.jobId}
                      entries={job.plan.plan.entries}
                      questionTexts={
                        new Set(questions.map((question) => question.questionText))
                      }
                    />
                  ) : null}

                  {questions.map((question) => (
                    <QuestionField
                      key={question.id}
                      jobId={job.jobId}
                      question={question}
                      value={drafts[job.jobId]?.[question.id]}
                      onChange={(value) => setDraft(job.jobId, question.id, value)}
                    />
                  ))}

                  {actionError[job.jobId] ? (
                    <p
                      data-testid={`applybot-action-error-${job.jobId}`}
                      className="text-sm text-destructive"
                    >
                      {actionError[job.jobId]}
                    </p>
                  ) : null}

                  {/*
                    TICKET 6dbe783 -- the card says WHY, rather than only
                    greying a button. The sentence is deliberately about
                    what the NEXT RUN would do, not about our schedule: a
                    user who is told "not supported yet" learns nothing
                    actionable, while one told "it would stop here again"
                    knows both why Resume is off and what to do instead.
                    It does not promise that saving will later be used --
                    that is `988c9c9`'s to deliver and claiming it now
                    would be the confident-false-success this chain's
                    ordering constraint exists to prevent.
                  */}
                  {cannotResume ? (
                    <p
                      data-testid={`applybot-resume-unavailable-${job.jobId}`}
                      className="text-sm text-muted-foreground"
                    >
                      ApplyBot can't act on this answer yet, so resuming would re-run this
                      application, cost the same again, and stop at this same question. Save your
                      answer here, then open the application to finish it yourself.
                    </p>
                  ) : null}

                  <div className="flex items-center gap-2">
                    {/*
                      THE PRIMARY ACTION FOLLOWS THE TRUTH ABOUT THIS PAUSE
                      (ticket 6dbe783). Resume shipped as the primary-styled
                      button with "Save answers" outlined beside it, which
                      is the right emphasis for a pause Resume can resolve
                      and exactly backwards for one it cannot. On a
                      not-yet-actionable pause the two swap: saving the
                      answer is the only non-destructive thing that is not
                      futile, so it takes the primary styling.
                    */}
                    <Button
                      type="button"
                      size="sm"
                      variant={cannotResume ? "default" : "outline"}
                      data-testid={`applybot-save-answers-${job.jobId}`}
                      disabled={saving[job.jobId] === true}
                      onClick={() => handleSaveAnswers(job.jobId)}
                    >
                      {saving[job.jobId] === true ? "Saving…" : "Save answers"}
                    </Button>
                    {/*
                      DISABLED, NOT REMOVED, when the pause is
                      not-yet-actionable. `disabled` is the ONE mechanism
                      that stops the spend -- there is deliberately no
                      second guard inside `handleResume`, because two
                      mechanisms mean either one can be deleted with the
                      suite still green, which is the mutation gap this
                      ticket was told to close rather than reproduce.
                      Removing the button entirely would also have worked
                      for the money and was rejected on product grounds:
                      `c378554` is the complaint that "End this
                      application" appears where it does not belong, and
                      silently dropping the one non-destructive exit while
                      leaving the destructive one is the shape of fixing
                      one of those two by breaking the other. A visible,
                      explained, inert Resume says "this cannot help here";
                      an absent one says nothing at all.
                    */}
                    <Button
                      type="button"
                      size="sm"
                      variant={cannotResume ? "outline" : "default"}
                      data-testid={`applybot-resume-${job.jobId}`}
                      disabled={resuming[job.jobId] === true || cannotResume}
                      onClick={() => handleResume(job.jobId)}
                    >
                      {resuming[job.jobId] === true ? "Resuming…" : "Resume"}
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      data-testid={`applybot-abandon-${job.jobId}`}
                      disabled={abandoning[job.jobId] === true}
                      onClick={() => handleAbandon(job.jobId)}
                    >
                      {abandoning[job.jobId] === true ? "Ending…" : "End this application"}
                    </Button>
                  </div>
                </div>
              ) : null}
            </div>
          );
        })}
      </CardContent>
    </Card>
  );
}

/**
 * One question's input, shaped by `controlKind` and by `structural` (§6.8,
 * af70329's stretched contract made visible). A structural pause is about
 * the form's SHAPE, not a field -- there is nothing to type, so this
 * renders it as a plain notice instead of a malformed text box or a
 * yes/no with no options to show.
 */
function QuestionField({
  jobId,
  question,
  value,
  onChange,
}: {
  jobId: string;
  question: ApplyBotPausedQuestionResponse;
  value: string | string[] | undefined;
  onChange: (value: string | string[]) => void;
}) {
  const testIdBase = `applybot-question-${jobId}-${question.id}`;

  if (question.structural) {
    return (
      <div
        data-testid={`${testIdBase}-structural`}
        className="rounded-md border border-dashed border-border bg-muted/50 px-3 py-2 text-sm"
      >
        <p className="font-medium text-foreground">{question.questionText}</p>
        <p className="mt-1 text-xs text-muted-foreground">
          This is about how the application itself is built, not something on it ApplyBot couldn't
          answer.
        </p>
      </div>
    );
  }

  if (question.controlKind === "file") {
    return (
      <div data-testid={`${testIdBase}-file`} className="text-sm">
        <p className="text-foreground">{question.questionText}</p>
        <p className="mt-1 text-xs text-muted-foreground">
          ApplyBot can't upload a file for you here -- open the application and attach this
          yourself.
        </p>
      </div>
    );
  }

  if (question.controlKind === "choice" && question.options === null) {
    // A plain yes/no -- the form gave no option LABELS, so these two are
    // the only answers that could ever be right (questionDraftFor's own
    // comment in submission/types.ts).
    const current = typeof value === "string" ? value : null;
    return (
      <fieldset data-testid={`${testIdBase}-boolean`} className="text-sm">
        <legend className="text-foreground">{question.questionText}</legend>
        <div className="mt-1 flex gap-2">
          {["Yes", "No"].map((option) => (
            <Button
              key={option}
              type="button"
              size="sm"
              variant={current === option ? "default" : "outline"}
              data-testid={`${testIdBase}-boolean-${option.toLowerCase()}`}
              onClick={() => onChange(option)}
            >
              {option}
            </Button>
          ))}
        </div>
      </fieldset>
    );
  }

  if (question.controlKind === "choice" || question.controlKind === "multi_choice") {
    const options = question.options ?? [];
    const multi = question.controlKind === "multi_choice";
    const selected = Array.isArray(value) ? value : value !== undefined ? [value] : [];
    return (
      <fieldset data-testid={`${testIdBase}-choice`} className="text-sm">
        <legend className="text-foreground">{question.questionText}</legend>
        <div className="mt-1 flex flex-col gap-1">
          {options.map((option) => (
            <label key={option.value} className="flex items-center gap-2">
              <input
                type={multi ? "checkbox" : "radio"}
                name={question.id}
                checked={selected.includes(option.value)}
                onChange={(event) => {
                  if (!multi) {
                    onChange(option.value);
                    return;
                  }
                  onChange(
                    event.target.checked
                      ? [...selected, option.value]
                      : selected.filter((v) => v !== option.value),
                  );
                }}
                className="h-4 w-4"
              />
              <span>{option.label}</span>
            </label>
          ))}
        </div>
      </fieldset>
    );
  }

  // "text" and "date".
  const textValue = typeof value === "string" ? value : "";
  return (
    <div className="text-sm">
      <label className="flex flex-col gap-1" htmlFor={testIdBase}>
        <span className="text-foreground">{question.questionText}</span>
        <input
          id={testIdBase}
          data-testid={testIdBase}
          type={question.controlKind === "date" ? "date" : "text"}
          value={textValue}
          onChange={(event) => onChange(event.target.value)}
          className={INPUT_CLASS}
        />
      </label>
    </div>
  );
}
