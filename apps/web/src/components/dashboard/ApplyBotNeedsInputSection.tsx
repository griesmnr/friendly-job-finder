import {
  APPLYBOT_BOOLEAN_ANSWER_NO,
  APPLYBOT_BOOLEAN_ANSWER_YES,
  type ApplicationResponse,
  type ApplyBotAnswerInput,
  type ApplyBotFillValue,
  type ApplyBotPausedJobResponse,
  type ApplyBotPausedQuestionResponse,
  type ApplyBotPlanEntry,
  type ApplyBotPlanRecord,
} from "@friendly-job-finder/shared";
import { useEffect, useRef, useState } from "react";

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

/**
 * THE ATTESTATION COPY (ticket 439cdbb). Collected here rather than inlined
 * because these three sentences ARE the fix -- the rest of this ticket is
 * plumbing that gets them on screen.
 *
 * WHAT THEY DELIBERATELY DO NOT SAY. Nicole's position on attestations is
 * open -- *"I don't know what the implications of attesting on my website
 * that you're over 18 and attesting on another site"* (2026-12-30) -- so
 * this copy describes what ApplyBot DOES, in the present tense, and never
 * promises what it will always do. "ApplyBot doesn't tick a box that
 * certifies something on your behalf" stays true if she later decides it
 * may; "never will" would have to be retracted. Nothing here decides that
 * question, and nothing here should read as though it had.
 *
 * RETIRED 2026-12-31 (`a4fd1a7`): she decided. Asked as a quiz question,
 * she chose "Settled -- it never attests" -- the never-attest rule IS
 * settled now, and the paragraph above describes a question that is no
 * longer open, not the current state. The hedge it argued for was sound
 * reasoning, not a mistake: it protected against having to retract a
 * stronger promise while her answer was still pending. Now that she has
 * answered, it has nothing left to protect, so the copy below has
 * strengthened from "doesn't" to "will never", matching the preferences
 * page's own pinned wording (`ApplicationPreferencesPage.tsx`'s *"It will
 * never tick 'I have read and agree'..."*). If she ever reverses this
 * decision, the copy is what changes first -- and per CLAUDE.md's copy
 * rule, it must then describe what her setting DOES, not a build state.
 *
 * "attestation" is her own word for these, so it is not jargon smuggled in
 * from the design doc.
 *
 * NO COST FIGURE ON SCREEN, though the loop this fixes cost $0.22-$0.24 a
 * press. "would only ask you the same thing again" is the part she can act
 * on; a price tag reads as an alarm, and this section has already had one
 * announcement-shaped prototype rejected as "pretty unsettling" (633c31a).
 */
const ATTESTATION_NOTICE =
  "ApplyBot will never tick a box that certifies something on your behalf, so there's nothing to answer here. This one is yours to tick, on the employer's own form.";

const RESUME_BLOCKED_BY_ATTESTATION =
  "ApplyBot stops at an attestation every time it reads this form, so resuming would only ask you the same thing again. Open the application and finish it yourself.";

/** Appended to the line above only when there is in fact a plan on screen to copy from. */
const RESUME_BLOCKED_PLAN_SUFFIX = " Everything ApplyBot worked out is listed above.";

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
function planRowsToShow(
  entries: readonly ApplyBotPlanEntry[],
  questionTexts: ReadonlySet<string>,
): ApplyBotPlanEntry[] {
  return entries.filter(
    (entry) => entry.action !== "ask" || !questionTexts.has(entry.question.text),
  );
}

function PlanSummary({
  jobId,
  entries,
  questionTexts,
}: {
  jobId: string;
  entries: ApplyBotPlanEntry[];
  questionTexts: ReadonlySet<string>;
}) {
  const rows = planRowsToShow(entries, questionTexts);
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
 * KEEPS THE LATEST OCCURRENCE -- CHANGED FROM THE EARLIEST BY TICKET
 * 988c9c9, and the reason is a measured loop, not tidiness.
 *
 * 6dbe783 kept the EARLIEST row so the question `id` that `drafts` is keyed
 * by, and that "Save answers" writes to, would not move when a later pause
 * appended another duplicate. That was self-consistent while NOTHING read
 * an answer back. It stopped being consistent the moment `chooseResume`
 * started reading one, because the server's reader takes the LAST answered
 * row and resolves it against the options AS THEY ARE NOW. Earliest-wins
 * display plus latest-wins reading is a cycle, and the `fable` review of
 * 988c9c9 walked it:
 *
 *   answer `tailored:t1` -> re-tailor, so t2 supersedes t1 -> Resume -> the
 *   re-ask appends row 2 with FRESH options -> the card still shows row 1's
 *   STALE options, whose only tailored value is `t1` -> Save writes row 1 ->
 *   the reader finds row 1's answer stale -> asks again. $0.22-$0.24 a lap,
 *   and the only exit is picking a base resume -- i.e. the loop traps
 *   exactly the option Nicole said she wants (`a98738f` option 4).
 *
 * One of the two rules had to give, and it is this one: the row the user
 * sees must be the row the server will read, with the options the server
 * will resolve against. Keeping the latest gives all three at once.
 *
 * THE DRAFT KEY MOVES WITH IT, deliberately. `drafts` is keyed by the
 * rendered row's id, so the kept row changing means "Save answers" writes to
 * the newest row -- which is the one the reader consults. The property
 * 6dbe783 wanted from earliest-wins (a refetch not moving the user's typing
 * onto a different row) is preserved differently: `seedDrafts` carries the
 * group's most recent answer onto the kept row, so a refetch that appends a
 * duplicate shows the same answer on the row that now counts, rather than
 * stranding it on a row the card no longer renders.
 *
 * MATCHES ON `questionText` ALONE. Within one job that is the question's
 * identity: the same employer control asked twice produces the same
 * sentence, and two genuinely different controls do not share one. It
 * deliberately does not compare `options` as well -- a re-ask whose option
 * list has legitimately changed (a resume uploaded since the first ask) is
 * still the same question, and showing it twice because the lists differ
 * would be the defect this exists to remove. That is also why keeping the
 * LATEST is the version that works: the whole point of a re-ask is that its
 * option list is the current one.
 *
 * ORDER IS THE FIRST OCCURRENCE'S, not the kept row's. A question that has
 * been asked twice does not jump down the card past questions asked after
 * it the first time; only its CONTENT is replaced by the newer row.
 */
function collapseRepeatedQuestions(
  questions: readonly ApplyBotPausedQuestionResponse[],
): ApplyBotPausedQuestionResponse[] {
  const indexByText = new Map<string, number>();
  const kept: ApplyBotPausedQuestionResponse[] = [];
  for (const question of questions) {
    const seenAt = indexByText.get(question.questionText);
    if (seenAt === undefined) {
      indexByText.set(question.questionText, kept.length);
      kept.push(question);
      continue;
    }
    kept[seenAt] = question;
  }
  return kept;
}

/** A draft answer per question, keyed by questionId, scoped to one job. */
type AnswerDrafts = Record<string, string | string[]>;

/**
 * The "save this answer for future applications" checkbox's OWN draft
 * state per question, keyed by questionId, scoped to one job (ticket
 * `0974a0b`) -- deliberately a SEPARATE map from `AnswerDrafts` above,
 * never folded into it: a missing entry here means "never touched",
 * which this file reads as the checked default, while a missing entry in
 * `AnswerDrafts` means "nothing typed", which is blank. Conflating the two
 * would make an untouched checkbox indistinguishable from an unanswered
 * question.
 *
 * ABSENCE IS THE DEFAULT-CHECKED STATE, ON PURPOSE. Nicole's control is
 * "defaulted to already checked", and a `Record` with no entry for a
 * question the card has not yet rendered a toggle for is exactly that --
 * no `useState` initialization has to walk every question on every job to
 * pre-seed `true` into this map. `isSaveForFutureChecked` below is the one
 * place that reads "missing" as `true`.
 */
type SaveForFutureDrafts = Record<string, boolean>;

/**
 * The checkbox's current value for one question -- `true` until the user
 * touches it, exactly as `SaveForFutureDrafts`'s own comment says. This is
 * the one place that default lives; every reader (the checkbox's own
 * `checked` prop, and `persistAnswers`' submit-time read) goes through
 * this function rather than each re-deriving "missing means true".
 */
function isSaveForFutureChecked(
  drafts: SaveForFutureDrafts | undefined,
  questionId: string,
): boolean {
  return drafts?.[questionId] ?? true;
}

function isBlankDraft(value: string | string[] | undefined): boolean {
  if (value === undefined) return true;
  return Array.isArray(value) ? value.length === 0 : value.trim().length === 0;
}

/**
 * Narrows a carried-over answer to the values the KEPT row actually offers
 * (ticket 17f7bf2's review). `seedDrafts` below carries a duplicate group's
 * most recent answer onto the fresh row by TEXT alone -- deliberately, see
 * that function's comment -- but the fresh row's `options` can have moved
 * on since that answer was given (a re-tailor supersedes `tailored:t1` with
 * `tailored:t2`), and a stale value that is not among the fresh options is
 * not a draft at all: it renders as nothing checked, and a press of Resume
 * or Save would write back a value the user never saw selected, silently,
 * forever (seedDrafts would carry THAT onto the next duplicate too).
 *
 * `choice` and `multi_choice` are the only kinds with an option list to
 * check an answer against -- `text` and `date` have none, and a `choice`
 * with `options === null` is the yes/no case (QuestionField's own
 * `-boolean` branch), where "Yes"/"No" is not drawn from a list either, so
 * both are returned unfiltered.
 *
 * For `multi_choice` the stored answer may itself be a list, and the right
 * behaviour is to keep the members still offered rather than drop the whole
 * answer for one stale member -- a re-tailor invalidating ONE of several
 * selected resumes should not also un-check the others.
 */
function filterAnswerToOptions(
  question: ApplyBotPausedQuestionResponse,
  answer: string | string[],
): string | string[] | undefined {
  if (question.controlKind !== "choice" && question.controlKind !== "multi_choice") return answer;
  if (question.options === null) return answer;
  const validValues = new Set(question.options.map((option) => option.value));
  if (question.controlKind === "multi_choice") {
    const kept = (Array.isArray(answer) ? answer : [answer]).filter((value) =>
      validValues.has(value),
    );
    return kept.length > 0 ? kept : undefined;
  }
  return typeof answer === "string" && validValues.has(answer) ? answer : undefined;
}

/**
 * Seeds a job's drafts from whatever it has already answered, so a reopened
 * section shows the user's own prior answer rather than a blank box.
 *
 * KEYED TO THE ROWS THAT RENDER (ticket 988c9c9). It seeds the COLLAPSED
 * list, not every row: a draft on a row the card does not render is a draft
 * "Save answers" would still write -- onto a duplicate the server's reader
 * will not consult -- which is half of the loop `collapseRepeatedQuestions`
 * above describes. Within a duplicate group the MOST RECENT non-null answer
 * wins and lands on the kept (latest) row, so she still sees what she last
 * said, on the row that now counts.
 *
 * CHECKED AGAINST THE KEPT ROW'S OWN OPTIONS (ticket 17f7bf2's review). The
 * carried-over answer is resolved by `filterAnswerToOptions` above before it
 * becomes a draft, so a stale value absent from the fresh row's options is
 * dropped rather than silently pre-selected (and silently written back).
 */
function seedDrafts(job: ApplyBotPausedJobResponse): AnswerDrafts {
  const latestAnswerByText = new Map<string, string | string[]>();
  for (const question of job.questions) {
    if (question.answer !== null) latestAnswerByText.set(question.questionText, question.answer);
  }
  const drafts: AnswerDrafts = {};
  for (const question of collapseRepeatedQuestions(job.questions)) {
    const answer = latestAnswerByText.get(question.questionText);
    if (answer === undefined) continue;
    const filtered = filterAnswerToOptions(question, answer);
    if (filtered !== undefined) drafts[question.id] = filtered;
  }
  return drafts;
}

/**
 * What an attempt to write a job's drafts to the answers API did, in the
 * only four shapes its callers care about (ticket 17f7bf2).
 *
 * IT EXISTS BECAUSE RESUME NOW DEPENDS ON THE ANSWER LANDING. A boolean
 * would collapse the two failures, and they need opposite handling: on
 * `job-gone` the card is already removed and every per-job entry with it,
 * so a caller must touch nothing further; on `failed` the card is still on
 * screen with an error line on it and the caller has to hand its own
 * in-flight flag back. `nothing-to-store` is a third thing again -- not a
 * failure at all, just a press with an empty form, which must still resume.
 */
type AnswerWriteOutcome = "stored" | "nothing-to-store" | "job-gone" | "failed";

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
  // Ticket 0974a0b: the save-for-future checkbox's own per-question state,
  // kept apart from `drafts` -- see `SaveForFutureDrafts`'s own comment.
  const [saveForFuture, setSaveForFutureDrafts] = useState<Record<string, SaveForFutureDrafts>>({});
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
    setSaveForFutureDrafts((prev) => withoutJobId(prev, jobId));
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
        setSaveForFutureDrafts((prev) => withoutJobIds(prev, arrived));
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

  /** The save-for-future checkbox's own setter (ticket 0974a0b) -- `setDraft`'s twin, over the separate map. */
  function setSaveForFuture(jobId: string, questionId: string, checked: boolean) {
    setSaveForFutureDrafts((prev) => ({
      ...prev,
      [jobId]: { ...(prev[jobId] ?? {}), [questionId]: checked },
    }));
  }

  /**
   * Writes whatever is in `jobId`'s drafts to the answers API (ticket
   * 17f7bf2) -- the shared body of the TWO actions that can now store an
   * answer, where before this there was only one and it lived behind its
   * own button.
   *
   * THE DEFECT THIS EXISTS TO FIX. `handleResume` called
   * `resumeApplyBotJob(jobId)` and nothing else, so selecting an option and
   * pressing Resume -- the primary action, the one that reads as "I've
   * looked at this, here's my answer, carry on" -- removed the card and
   * discarded the selection. It never reached the server at all: Nicole's
   * live database showed `answer IS NULL` on all five of her question rows
   * and one job carrying three byte-identical copies of the same question,
   * which is what each lap costs ($0.22-$0.24 of field mapping, re-asked).
   *
   * THE WHOLE POINT IS THAT THE CALLER CAN STOP. This returns an outcome
   * rather than swallowing one, because a resume that goes ahead on a
   * FAILED save is worse than the bug it replaces: the answer does not
   * store, the worker runs anyway, it re-asks, it charges -- and now the
   * card vanishes as though it had all worked. A silent failure becomes a
   * confident false one. See `handleResume` below for the bail-outs.
   */
  async function persistAnswers(jobId: string): Promise<AnswerWriteOutcome> {
    const jobDrafts = drafts[jobId] ?? {};
    // Ticket 0974a0b: "submitted with the answer, so the flag and the text
    // are one write" -- looked up here, at the one place that write is
    // built, rather than carried separately. `offerSaveForFutureApplications`
    // is the single source of truth for whether a checkbox was ever on
    // screen for this question; a question this job does not currently
    // have (or that never offered the checkbox) always sends `false`,
    // whatever stray state `saveForFuture` might hold for its id.
    const job =
      state.phase === "loaded" ? state.jobs.find((candidate) => candidate.jobId === jobId) : null;
    const offersSaveByQuestionId = new Map(
      (job?.questions ?? []).map((question) => [
        question.id,
        question.offerSaveForFutureApplications,
      ]),
    );
    const saveForFutureDrafts = saveForFuture[jobId];
    const answers: ApplyBotAnswerInput[] = Object.entries(jobDrafts)
      .filter(([, value]) => !isBlankDraft(value))
      .map(([questionId, answer]) => ({
        questionId,
        answer,
        saveForFutureApplications:
          offersSaveByQuestionId.get(questionId) === true
            ? isSaveForFutureChecked(saveForFutureDrafts, questionId)
            : false,
      }));
    if (answers.length === 0) return "nothing-to-store";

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
        return "job-gone";
      }
      setActionError((prev) => ({
        ...prev,
        [jobId]: "Couldn't save your answers just now. Try again.",
      }));
      return "failed";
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
    return "stored";
  }

  /**
   * "Save for later" -- store the answer and leave the job exactly where it
   * is. Since ticket 17f7bf2 this is the ONLY thing on the card that does
   * not queue a run, which is the whole reason it survived that ticket; see
   * the button's own comment for what it is for now that Resume saves too.
   */
  async function handleSaveAnswers(jobId: string) {
    await persistAnswers(jobId);
  }

  /**
   * ONE GESTURE: store the answers, then tell the worker to carry on
   * (ticket 17f7bf2).
   *
   * NICOLE'S MODEL, in her own words while dropping the separate per-job
   * presence control: *"I think resume is the presence signal, and we should
   * have it queue and run again when somebody hits resume."* Resume is the
   * single press meaning "I've looked at this, here's my answer, carry on",
   * so it has to carry the answer. The alternative this ticket weighed --
   * Resume disabled until Save had been pressed -- is a second step wearing
   * a guard's clothes, and it is the exact shape `988c9c9` had just finished
   * deleting (a Resume withheld with a sentence explaining why it was
   * useless).
   *
   * A FAILED SAVE STOPS THE RESUME, and that ordering is the reason this
   * ticket was BLOCKED rather than merely queued. Resuming on top of a save
   * that did not land re-asks the same question, spends another field-
   * mapping call on it, and removes the card as though it had worked --
   * strictly worse than losing the answer loudly. So:
   *
   *  - `failed`    -- the error line is already up and the card is still
   *                   there; hand the in-flight flag back so she can press
   *                   it again, and do NOT resume.
   *  - `job-gone`  -- a 404 means the job moved on in another tab
   *                   (`b26ada9`), so there is nothing to resume either.
   *                   `removeJob` has already cleared every per-job entry
   *                   including `resuming`, so touch nothing further: writing
   *                   a flag back here is precisely the stale-entry hazard
   *                   the fetch effect's arrival clearing exists to catch.
   *  - `nothing-to-store` -- not a failure. A press with an empty form (a
   *                   structural pause, a file question, or simply nothing
   *                   typed) still resumes, exactly as it did before this
   *                   ticket.
   */
  async function handleResume(jobId: string) {
    setResuming((prev) => ({ ...prev, [jobId]: true }));
    setActionError((prev) => ({ ...prev, [jobId]: null }));
    const written = await persistAnswers(jobId);
    if (written === "job-gone") return;
    if (written === "failed") {
      setResuming((prev) => ({ ...prev, [jobId]: false }));
      return;
    }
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
          // Ticket 6dbe783: derived once per job and used by everything
          // below -- the collapsed list is what renders, so the plan
          // summary's "already shown as a question" set is computed from the
          // same list the user sees.
          const questions = collapseRepeatedQuestions(job.questions);
          /**
           * TICKET 439cdbb -- is Resume futile on this job?
           *
           * ANY attestation row makes it futile, not only a job whose ONLY
           * question is one. Re-planning re-reads every label on the form,
           * so the unconditional refusal fires again however many of the
           * OTHER questions she answered correctly -- and the mixed case is
           * the likely one on a real posting (the Greenhouse form
           * docs/applybot-form-filling.md §7.4 cites has two attestation
           * boxes alongside ordinary fields). A gate written as "the only
           * open question is an attestation" would leave the $0.22-$0.24
           * loop live on exactly that form.
           *
           * READ FROM `job.questions`, NOT the collapsed list: the gate
           * should see every row the job carries, including the duplicate
           * attestations earlier futile resumes already appended, so it
           * cannot depend on which row collapsing happens to keep.
           *
           * ANSWERED ROWS STILL COUNT, and the reason is the MECHANISM, not
           * an observed population: an earlier draft of this comment claimed
           * "Nicole's own database has answered question rows in it", which
           * is false. MEASURED on 2026-12-30: 6 question rows across 4 jobs,
           * and 0 of them answered (`answered_at IS NOT NULL` returns zero,
           * and so does `answer IS NOT NULL`).
           *
           * What makes an answered attestation still count is that
           * `loadAnswers` (api submission/index.ts) reads preferences and
           * voluntary disclosures and NOTHING from
           * `applybot_job_questions`, so a stored answer is never consumed
           * and the next plan reaches the identical refusal. A gate written
           * as "outstanding AND attestation" would therefore hand the whole
           * loop back the moment she answered one -- which, before this
           * ticket, the card invited her to do.
           */
          const blockedByAttestation = job.questions.some((question) => question.attestation);
          const planRowsShown =
            job.plan === null
              ? 0
              : planRowsToShow(
                  job.plan.plan.entries,
                  new Set(questions.map((question) => question.questionText)),
                ).length;
          const resumeBlockedReason = blockedByAttestation
            ? planRowsShown > 0
              ? RESUME_BLOCKED_BY_ATTESTATION + RESUME_BLOCKED_PLAN_SUFFIX
              : RESUME_BLOCKED_BY_ATTESTATION
            : null;
          const resumeReasonId = `applybot-resume-blocked-${job.jobId}`;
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
                NOTHING SITS HERE ANY MORE, AND THE GAP IS THE TICKET.
                `ab799e1` rendered a per-job "I'm here, go ahead" clearance
                at this exact spot, always visible and independent of
                `isOpen`. Nicole pressed it on her own paused jobs and
                removed it (`ca53c77`, 2026-12-31): *"I thought that we were
                going to take out the I'm here, go ahead idea, because when
                they need input, they need to go act something, and there's
                a resume button... I don't have a good conceptual
                understanding of what that button is."* Resume below is the
                real action and, since the same decision, the presence
                signal the worker acts on -- so a second control in front of
                it was ceremony on top of a gesture already made. Do not
                re-add one here without her: a confirmation in front of a
                submission is the thing she declined by name, on the
                argument that the consent moment is the submission-mode
                choice.
              */}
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
                      questionTexts={new Set(questions.map((question) => question.questionText))}
                    />
                  ) : null}

                  {questions.map((question) => (
                    <QuestionField
                      key={question.id}
                      jobId={job.jobId}
                      question={question}
                      value={drafts[job.jobId]?.[question.id]}
                      onChange={(value) => setDraft(job.jobId, question.id, value)}
                      saveForFuture={isSaveForFutureChecked(saveForFuture[job.jobId], question.id)}
                      onSaveForFutureChange={(checked) =>
                        setSaveForFuture(job.jobId, question.id, checked)
                      }
                    />
                  ))}

                  {/*
                    TICKET 439cdbb -- the disabled Resume's reason, shown
                    rather than hidden.

                    WHY A VISIBLE REASON AND A DISABLED BUTTON, instead of
                    removing Resume from this card. Nicole's precedent is
                    bfd1536, where she chose a disabled button carrying its
                    own done-ness over a separate pill, and 3aa8f47 applied
                    the same rule to the row button with her approval. A
                    Resume that vanishes reads as the card losing a
                    capability; a disabled one with a reason beside it reads
                    as the state the job is actually in.

                    ABOVE the buttons, not beside them: it is the reason the
                    next control is inert, so it has to be read first. It
                    sits above `actionError` for the same reason -- an error
                    is about a press that just happened, and a press cannot
                    happen here.
                  */}
                  {resumeBlockedReason !== null ? (
                    <p
                      id={resumeReasonId}
                      data-testid={`applybot-resume-blocked-${job.jobId}`}
                      className="text-sm text-muted-foreground"
                    >
                      {resumeBlockedReason}
                    </p>
                  ) : null}

                  {actionError[job.jobId] ? (
                    <p
                      data-testid={`applybot-action-error-${job.jobId}`}
                      className="text-sm text-destructive"
                    >
                      {actionError[job.jobId]}
                    </p>
                  ) : null}

                  <div className="flex items-center gap-2">
                    {/*
                      TICKET 988c9c9: back to the shipped emphasis, outlined
                      beside a primary Resume. 6dbe783 swapped these two for
                      the resume-choice pause, on the true-at-the-time
                      grounds that Resume could not resolve it -- it can
                      now, so Resume is the primary action again and the
                      swap, its disable, and the paragraph above it are all
                      deleted rather than made conditional on nothing.

                      TICKET 17f7bf2 RELABELLED IT, and kept it. Resume now
                      saves too, so "Save answers" had become a lie by
                      implication: two buttons both claiming to be how you
                      save an answer, one of which you must press first.
                      That reading is what cost Nicole her answer, and two
                      buttons where she expects one is the friction she has
                      spent two evenings removing.

                      WHY IT IS NOT DELETED. What distinguishes the two is
                      not what they store, it is what happens afterwards --
                      so the label now says that, and the button becomes an
                      escape hatch rather than a step. It is the only way to
                      bank an answer WITHOUT spending a run: a pause with
                      two questions, one of which she has to go and look up,
                      otherwise forces her to either resume on a half-
                      answered form (which re-asks and charges) or lose what
                      she already knew. Deleting a control is also a product
                      decision of exactly the class this ticket is scoped
                      out of -- the per-job presence control next door was
                      removed under its own ticket (`ca53c77`), on Nicole's
                      own say-so, which is the bar. Flagged for her to
                      overrule.
                    */}
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      data-testid={`applybot-save-answers-${job.jobId}`}
                      disabled={saving[job.jobId] === true}
                      onClick={() => handleSaveAnswers(job.jobId)}
                    >
                      {saving[job.jobId] === true ? "Saving…" : "Save for later"}
                    </Button>
                    {/*
                      TICKET 988c9c9: `cannotResume` is gone from this
                      button's `disabled`, because the condition behind it
                      is gone. 6dbe783 disabled Resume on the resume-choice
                      pause because nothing read the answer back, so a press
                      bought a second identical question and another
                      $0.22-$0.24 field-mapping call. `chooseResume` reads
                      the answer now, so a press on an ANSWERED resume
                      choice gets the job past the question -- which is the
                      one thing Resume is for. `disabled` is back to the
                      in-flight guard alone.

                      TICKET 17f7bf2: and it still is. The other candidate
                      fix for the lost answer was to disable this until the
                      answers had been saved; `handleResume` stores them
                      itself instead, so there is nothing left for a disable
                      to guard against and no state in which this button is
                      present but inert.

                      TICKET 439cdbb ADDS ONE BACK, and the distinction
                      matters because this button's history is two tickets
                      of deleting exactly this. 988c9c9 and 17f7bf2 both
                      removed a disable that guarded against a press which
                      WOULD HAVE WORKED once the real defect was fixed --
                      the answer was readable, or storable, and withholding
                      Resume was a second step wearing a guard's clothes.
                      This one guards against a press that cannot work at
                      any point in the future: `fields/plan.ts` refuses an
                      attestation on every plan, on the label alone, so
                      re-planning reaches the identical refusal. There is no
                      fix on the other side of it that would make the press
                      productive -- only Nicole deciding ApplyBot may tick
                      the box, which is hers. (Settled 2026-12-31, `a4fd1a7`:
                      she decided it never will. This guard is unaffected
                      either way -- it never depended on which way she'd
                      decide, only on there being no decided way to make the
                      press productive.)

                      `aria-describedby` points at the reason paragraph
                      above, so the explanation is attached to the control
                      rather than merely near it.
                    */}
                    <Button
                      type="button"
                      size="sm"
                      variant="default"
                      data-testid={`applybot-resume-${job.jobId}`}
                      disabled={resuming[job.jobId] === true || blockedByAttestation}
                      aria-describedby={resumeBlockedReason !== null ? resumeReasonId : undefined}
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
 * "Save this answer for future applications" (her own label, ticket
 * `0974a0b`) -- CHECKED BY DEFAULT, rendered to the right of the question
 * it belongs to. A standalone component because every branch of
 * `QuestionField` below puts it next to a differently-shaped question (a
 * `<legend>`, a `<label>`'s own text), and the control itself -- the input,
 * the label text, the test id -- must be byte-identical wherever it lands.
 *
 * NEVER RENDERED UNCONDITIONALLY BY THIS COMPONENT ITSELF: every call site
 * below gates it on `question.offerSaveForFutureApplications`, which is
 * where ALL the suppression rules (company-specific, undecided, attestation,
 * structural) already live -- server-side, once, in the one response mapper
 * both read paths share (`apps/api`'s routes.ts). This component has no
 * opinion of its own about when it should appear; it only renders the
 * control once a caller has decided to.
 */
function SaveForFutureCheckbox({
  jobId,
  questionId,
  checked,
  onChange,
}: {
  jobId: string;
  questionId: string;
  checked: boolean;
  onChange: (checked: boolean) => void;
}) {
  return (
    <label className="flex shrink-0 items-center gap-1.5 text-xs font-normal text-muted-foreground">
      <input
        type="checkbox"
        data-testid={`applybot-question-${jobId}-${questionId}-save-for-future`}
        checked={checked}
        onChange={(event) => onChange(event.target.checked)}
        className="h-4 w-4 shrink-0"
      />
      <span>Save this answer for future applications</span>
    </label>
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
  saveForFuture,
  onSaveForFutureChange,
}: {
  jobId: string;
  question: ApplyBotPausedQuestionResponse;
  value: string | string[] | undefined;
  onChange: (value: string | string[]) => void;
  /** The save-for-future checkbox's own current value (ticket 0974a0b) -- meaningless, and ignored, when `question.offerSaveForFutureApplications` is false. */
  saveForFuture: boolean;
  onSaveForFutureChange: (checked: boolean) => void;
}) {
  const testIdBase = `applybot-question-${jobId}-${question.id}`;
  /**
   * Built once and reused by every branch below rather than each branch
   * re-reading `question.offerSaveForFutureApplications` and re-wiring the
   * same three props. `null` means "not offered here" -- a branch renders
   * nothing in that case, never a disabled or unchecked control (her own
   * distinction: absence, not an unchecked box).
   */
  const saveForFutureCheckbox = question.offerSaveForFutureApplications ? (
    <SaveForFutureCheckbox
      jobId={jobId}
      questionId={question.id}
      checked={saveForFuture}
      onChange={onSaveForFutureChange}
    />
  ) : null;

  /**
   * TICKET 439cdbb -- an attestation renders as a NOTICE, not a control.
   *
   * Checked BEFORE `structural` only because it is the newer branch; the
   * two are mutually exclusive by construction (one `kind` column, see
   * `attestation`'s comment in shared). The copy differs because the
   * situations differ: a structural pause has no question to answer
   * anywhere, while this one is a real question the user CAN answer --
   * on the employer's form, where it will actually be read.
   *
   * The employer's wording is still shown verbatim, and that is the whole
   * point of showing it at all: the user has to recognise which box they
   * are being told to tick themselves.
   */
  if (question.attestation) {
    return (
      <div
        data-testid={`${testIdBase}-attestation`}
        className="rounded-md border border-dashed border-border bg-muted/50 px-3 py-2 text-sm"
      >
        <p className="font-medium text-foreground">{question.questionText}</p>
        <p className="mt-1 text-xs text-muted-foreground">{ATTESTATION_NOTICE}</p>
      </div>
    );
  }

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
    //
    // THE TWO STRINGS ARE SHARED CONSTANTS SINCE TICKET 551ddf0, not
    // literals: the planner reads this answer back on the next re-plan and
    // matches it exactly, so the button and the reader have to be the same
    // fact. See APPLYBOT_BOOLEAN_ANSWER_YES's comment in packages/shared.
    const current = typeof value === "string" ? value : null;
    return (
      // TICKET 0974a0b, review fix (opus, F1). The checkbox used to sit
      // INSIDE the `<legend>`, which made it part of the fieldset's own
      // accessible name -- a `<legend>` IS the group's name, and a group's
      // name is announced with EVERY option inside it (measured: "Which
      // tools have you used? Save this answer for future applications" on
      // every radio). Hoisted out to a sibling flex row instead, the exact
      // shape the text/date branch below already uses and for the same
      // reason its own comment gives: nesting it inside the thing whose
      // name gets read aloud is the defect, not merely a style choice.
      <div className="flex items-start justify-between gap-3">
        <fieldset data-testid={`${testIdBase}-boolean`} className="flex-1 text-sm">
          <legend className="text-foreground">{question.questionText}</legend>
          <div className="mt-1 flex gap-2">
            {[APPLYBOT_BOOLEAN_ANSWER_YES, APPLYBOT_BOOLEAN_ANSWER_NO].map((option) => (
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
        {saveForFutureCheckbox}
      </div>
    );
  }

  if (question.controlKind === "choice" || question.controlKind === "multi_choice") {
    const options = question.options ?? [];
    const multi = question.controlKind === "multi_choice";
    const selected = Array.isArray(value) ? value : value !== undefined ? [value] : [];
    return (
      // Same fix, same reason -- see the boolean branch's comment above.
      // ALSO fixes a second measured defect specific to this branch: with
      // the checkbox inside the fieldset it was the FIRST `role=checkbox`
      // in DOM order, ahead of the real options, so a `multi_choice`
      // question read as though it had an extra option at position zero.
      // Outside the fieldset entirely, it is neither in the group's name
      // nor in its option list.
      <div className="flex items-start justify-between gap-3">
        <fieldset data-testid={`${testIdBase}-choice`} className="flex-1 text-sm">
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
        {saveForFutureCheckbox}
      </div>
    );
  }

  // "text" and "date".
  const textValue = typeof value === "string" ? value : "";
  // TICKET 5911aec. `question.multiline`/`question.maxLength` are
  // structural signals off the employer's OWN control (fields/plan.ts's
  // buildQuestion, never guessed from `questionText`) and are only ever
  // set for a `text` question -- the `&&` guard is belt-and-braces against
  // a `date` control, which the wire contract never gives either field to
  // but whose rendering must not change regardless.
  const isMultiline = question.controlKind === "text" && question.multiline;
  const maxLength = question.controlKind === "text" ? question.maxLength : null;
  const sharedProps = {
    id: testIdBase,
    "data-testid": testIdBase,
    value: textValue,
    // NO native `maxLength` HERE (review fix, ticket 5911aec FINDING 2).
    // The comment this replaced said the box "refuses the keystroke" --
    // true for typing, false for paste, and an essay arrives by paste.
    // Every browser TRUNCATES pasted content to fit a native `maxLength`,
    // silently, and the counter below would then read a reassuring
    // "2000 / 2000 characters" over an answer that already lost its
    // ending. That is exactly what 0550509 refused in the comment three
    // lines above the code it edited in `fields/plan.ts`: "A BOX THAT
    // CANNOT HOLD THE WHOLE ANSWER DOES NOT GET PART OF IT ... the user
    // is then told the real question on the card and can shorten it
    // themselves -- which is the only party allowed to decide which of
    // their sentences to drop." A native attribute hands that decision to
    // the browser instead, which drops the end -- and makes the
    // server-side refusal unreachable from this card. So: no native cap.
    // The counter and the over-limit state below are what is left to
    // carry the limit, and under this fix they become the ONLY signal she
    // gets before the server refuses to fill an over-length answer.
    onChange: (event: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) =>
      onChange(event.target.value),
  };
  return (
    <div className="text-sm">
      <div className="flex items-start justify-between gap-3">
        {/*
          TICKET 0974a0b: the checkbox is a SIBLING of this `<label>`, never
          a child of it -- same lesson 5911aec already applied to the
          char-count `<span>` two sections below. `getByLabelText` resolves
          a control's accessible name from everything this `<label>` wraps,
          so nesting "Save this answer for future applications" in here
          would make the input's accessible name grow a second sentence
          on top of it, exactly the defect that ticket's review fix
          removed for the character counter. Kept out here instead, this
          checkbox can never join it.
        */}
        <label className="flex flex-1 flex-col gap-1" htmlFor={testIdBase}>
          <span className="text-foreground">{question.questionText}</span>
          {isMultiline ? (
            // Sized for a paragraph (design note, ticket 5911aec): six rows
            // is visible without scrolling for most answers, `resize-y` lets
            // the user grow it for a longer one, and a textarea scrolls
            // rather than clipping once content outgrows even that --
            // native behaviour, not anything this adds. Plain text only: no
            // rich-text control reaches this box, because the employer's own
            // control does not take one either (out of scope, ticket
            // 5911aec).
            <textarea {...sharedProps} rows={6} className={`${INPUT_CLASS} resize-y`} />
          ) : (
            <input
              {...sharedProps}
              type={question.controlKind === "date" ? "date" : "text"}
              className={INPUT_CLASS}
            />
          )}
        </label>
        {saveForFutureCheckbox}
      </div>
      {maxLength !== null ? (
        // THE ONE THING 0550509's REFUSAL MADE SILENT FROM HER SIDE: an
        // answer longer than this is not filled and the question comes
        // back, with nothing on screen before now to explain why.
        //
        // OUTSIDE THE `<label>` (review fix, ticket 5911aec): a `<span>`
        // inside a `<label>` becomes part of the control's accessible
        // name, so this counter used to make the name read
        // "<question text> 0 / 300 characters" and mutate it on every
        // keystroke. Moved below the label so the accessible name is just
        // the question.
        <span
          data-testid={`${testIdBase}-char-count`}
          className={
            textValue.length > maxLength
              ? "text-xs text-destructive"
              : "text-xs text-muted-foreground"
          }
        >
          {textValue.length} / {maxLength} characters
        </span>
      ) : null}
    </div>
  );
}
